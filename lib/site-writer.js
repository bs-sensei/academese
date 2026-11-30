// Writes a journal's public website (lib/site.js) to a folder. Node only.
//
// It keeps a list of what it wrote in <dir>/.academese-site.json and touches
// nothing else, so the folder can also hold a CNAME file or a .git directory
// (for GitHub Pages). Files that didn't change aren't rewritten, articles are
// copied only when new or changed, and anything that's no longer part of the
// site (a taken-down article, or the whole site once it's made private) is deleted.
import fs from 'node:fs/promises'
import nodePath from 'node:path'
import { createHash } from 'node:crypto'
import { buildSite } from './site.js'

const MANIFEST = '.academese-site.json'
const FONTS = new URL('../ui/vendor/fonts/', import.meta.url)
const sha256 = (data) => createHash('sha256').update(data).digest('hex')

/**
 * Build the site for one journal into `dir`.
 * @param {string} dir
 * @param {object} app   an open journal
 * @param {object} [o]
 * @param {(msg: string) => void} [o.log]
 * @param {number} [o.timeout]  how long to wait for an article's bytes, per article
 * @returns {Promise<{ public: boolean, changed: boolean, written: string[], removed: string[], missing: string[], warnings: string[], articles: number }>}
 */
export async function writeSite (dir, app, { log = () => {}, timeout = 20000 } = {}) {
  dir = nodePath.resolve(dir)
  await fs.mkdir(dir, { recursive: true })
  const manifest = await readManifest(dir)
  const next = {}
  const written = []
  const missing = []

  // Articles whose bytes aren't on this computer yet are left out for now;
  // the next build picks them up.
  let plan = await buildSite(app)
  if (plan.public) {
    const fetched = new Map()
    for (const f of plan.files) {
      const id = f.hash || null
      if (id && manifest[f.out] === id && await exists(nodePath.join(dir, f.out))) continue
      try {
        fetched.set(f.out, await app.readFile(f.path, { timeout }))
      } catch (err) {
        missing.push(f.path)
        log(`not on this computer yet, left out for now: ${f.path} (${err.message})`)
      }
    }
    if (missing.length) plan = await buildSite(app, { exclude: new Set(missing) })

    for (const [out, text] of plan.pages) {
      const data = Buffer.from(text)
      const id = sha256(data)
      next[out] = id
      if (manifest[out] === id && await exists(nodePath.join(dir, out))) continue
      await put(dir, out, data)
      written.push(out)
    }
    for (const f of plan.files) {
      const data = fetched.get(f.out)
      // Files from before articles were pinned by hash are compared by content.
      const id = f.hash || (data ? sha256(data) : manifest[f.out])
      next[f.out] = id
      if (!data) continue // unchanged
      if (!f.hash && manifest[f.out] === id && await exists(nodePath.join(dir, f.out))) continue
      await put(dir, f.out, data)
      written.push(f.out)
    }
    for (const name of plan.assets) {
      const out = 'assets/fonts/' + name
      let data
      try { data = await fs.readFile(new URL(name, FONTS)) } catch { continue } // a trimmed copy without fonts
      const id = sha256(data)
      next[out] = id
      if (manifest[out] === id && await exists(nodePath.join(dir, out))) continue
      await put(dir, out, data)
      written.push(out)
    }
  }

  // Whatever we wrote before and isn't part of the site any more.
  const removed = []
  for (const out of Object.keys(manifest)) {
    if (out in next) continue
    await fs.rm(nodePath.join(dir, out), { force: true })
    removed.push(out)
    await pruneDirs(dir, nodePath.dirname(out))
  }

  await put(dir, MANIFEST, Buffer.from(JSON.stringify(next, null, 2) + '\n'))
  return {
    public: plan.public,
    changed: written.length > 0 || removed.length > 0,
    written,
    removed,
    missing,
    warnings: plan.warnings,
    articles: plan.files.length
  }
}

async function readManifest (dir) {
  try {
    const m = JSON.parse(await fs.readFile(nodePath.join(dir, MANIFEST), 'utf8'))
    // Only paths this module could have written: no escaping the folder.
    return Object.fromEntries(Object.entries(m).filter(([k, v]) => typeof v === 'string' && safeRel(k)))
  } catch {
    return {}
  }
}

const safeRel = (p) => typeof p === 'string' && p && !p.startsWith('/') && !p.split('/').some((s) => s === '..' || s === '' || s === '.') && !p.includes('\\')

async function put (dir, rel, data) {
  if (!safeRel(rel)) throw new Error('Refusing to write outside the site folder: ' + rel)
  const file = nodePath.join(dir, rel)
  await fs.mkdir(nodePath.dirname(file), { recursive: true })
  await fs.writeFile(file + '.tmp', data)
  await fs.rename(file + '.tmp', file)
}

async function exists (file) {
  try { await fs.access(file); return true } catch { return false }
}

// Remove folders left empty, up to (not including) the site folder.
async function pruneDirs (dir, rel) {
  while (rel && rel !== '.') {
    try { await fs.rmdir(nodePath.join(dir, rel)) } catch { return }
    rel = nodePath.dirname(rel)
  }
}
