#!/usr/bin/env node
// Headless seeder, for an always-on machine such as a VPS.
//
//   node seed.js --storage ./data/seeder --join <journal key> [--join <another journal key>]
//
// It follows each journal, downloads every article from every editor's drive
// as soon as it's approved, and keeps sharing them, so the journal stays
// available when its editors are offline. Once the administrator adds it as a
// seeder (Editorial office → Seeders, with the key this prints), it also helps
// confirm the journal's log and keeps the clock for the dead man's switch. It
// can't publish, comment, or change anything else.
//
// Public website (optional): for a journal whose administrator turned on
// "Publish this journal as a public website", it also writes the journal's
// website to a folder and keeps it up to date (see docs/publishing.md):
//
//   --site ./public                  the folder (one journal)
//   --site 4c1ea9f2=./public/repair  a folder per journal: the start of its key, =, the folder
//   --serve 8080                     also serve the folder over HTTP on this port
//   --serve-host 127.0.0.1           where to listen (default 0.0.0.0, every address)
//   --on-build "git add -A && git commit -qm update && git push -q"
//                                    a command to run in the folder after each change
//
// Later runs need only --storage (and the --site options): the journals it
// follows are saved in <storage>.json. Stop it with Ctrl-C; it closes cleanly.
import fs from 'node:fs/promises'
import nodePath from 'node:path'
import { parseArgs } from 'node:util'
import { spawn } from 'node:child_process'
import { createShelfHost } from './lib/shelves.js'
import { writeSite } from './lib/site-writer.js'
import { createSiteServer } from './lib/site-server.js'

const { values: args } = parseArgs({
  options: {
    storage: { type: 'string', default: './data/seeder' },
    join: { type: 'string', multiple: true, default: [] },
    quiet: { type: 'boolean', default: false },
    site: { type: 'string', multiple: true, default: [] },
    serve: { type: 'string' },
    'serve-host': { type: 'string', default: '0.0.0.0' },
    'on-build': { type: 'string' }
  }
})

const { ReviewApp } = await import('./lib/app.js')
const root = args.storage.replace(/\/+$/, '')
const listFile = root + '.json'
const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`)

const host = createShelfHost({
  readConfig: async () => JSON.parse(await fs.readFile(listFile, 'utf8')),
  writeConfig: async (cfg) => {
    await fs.mkdir(nodePath.dirname(listFile), { recursive: true })
    await fs.writeFile(listFile + '.tmp', JSON.stringify(cfg, null, 2))
    await fs.rename(listFile + '.tmp', listFile)
  },
  legacyDir: '.',
  // A seeder only ever follows shelves; it never starts one.
  openShelf: ({ bootstrap, dir }) => {
    if (!bootstrap) throw new Error('A seeder follows existing journals; start one with web.js or the desktop app.')
    return new ReviewApp(nodePath.join(root, dir), { bootstrap, seeder: true }).ready()
  },
  log
})

await host.started
for (const key of args.join) {
  const r = await host.handle({
    method: 'POST',
    path: '/api/shelves',
    headers: { 'content-type': 'application/json' },
    body: null,
    text: () => JSON.stringify({ mode: 'join', key }),
    params: new URLSearchParams()
  })
  if (r.status === 200) log(`following journal ${key}`)
  else if (r.status !== 409) log(`could not follow ${key}: ${r.json.error}`)
}

const ids = host.ids()
if (!ids.length) {
  console.error('No journals to follow. Start with --join <journal key>.')
  process.exit(1)
}

// Wait for each shelf to open, then say what the administrator needs.
for (const id of ids) {
  for (let i = 0; i < 600 && !host.app(id); i++) await new Promise((resolve) => setTimeout(resolve, 100))
}
console.log('\nSeeder keys (add each in the journal’s Editorial office → Seeders):')
for (const id of ids) {
  const app = host.app(id)
  if (app) console.log(`  journal ${app.key}\n    seeder key ${app.writerKey}`)
  else console.log(`  journal ${id}…: could not be opened (see the log above)`)
}
console.log('')

// ---- public websites ----------------------------------------------------------
// --site DIR, or --site <start of a journal key>=DIR for each of several journals.
const sites = args.site.map((v) => {
  const m = /^([0-9a-fA-F]{4,64})=(.+)$/.exec(v)
  return m ? { prefix: m[1].toLowerCase(), dir: nodePath.resolve(m[2]) } : { prefix: null, dir: nodePath.resolve(v) }
})
if (sites.filter((x) => !x.prefix).length > 1) {
  console.error('Give at most one --site without a journal: use --site <start of the journal key>=<folder> for each journal.')
  process.exit(1)
}
if (sites.some((x) => !x.prefix) && ids.length > 1 && sites.length === 1) {
  console.error(`This seeder follows ${ids.length} journals. Say which goes where: --site <start of the journal key>=<folder>.`)
  process.exit(1)
}
const siteOf = (id) => {
  const app = host.app(id)
  const key = app ? app.key : id
  return sites.find((x) => x.prefix && key.startsWith(x.prefix)) || (ids.length === 1 ? sites.find((x) => !x.prefix) : null) || null
}
for (const x of sites.filter((x) => x.prefix)) {
  if (!ids.some((id) => (host.app(id) ? host.app(id).key : id).startsWith(x.prefix))) log(`--site ${x.prefix}=…: this seeder doesn’t follow a journal whose key starts with ${x.prefix}`)
}

const building = new Map() // id -> { running, again, timer }
function scheduleSite (id, delay = 3000) {
  const target = siteOf(id)
  if (!target) return
  let b = building.get(id)
  if (!b) { b = { running: null, again: false, timer: null }; building.set(id, b) }
  if (b.running) { b.again = true; return }
  clearTimeout(b.timer)
  b.timer = setTimeout(() => {
    b.running = buildSite(id, target.dir)
      .catch((err) => log(`website for ${id}: ${err.message}`))
      .finally(() => { b.running = null; if (b.again) { b.again = false; scheduleSite(id, 1000) } })
  }, delay)
}

async function buildSite (id, dir) {
  const app = host.app(id)
  if (!app) return
  const r = await writeSite(dir, app, { log })
  const name = (await app.journal()).title || 'journal ' + id
  if (!r.public) {
    if (r.changed) log(`${name}: not set to public any more; removed its website from ${dir}`)
    else if (!building.get(id).said) log(`${name}: not set to public (Editorial office → Journal details), so no website is built`)
    building.get(id).said = true
  } else {
    building.get(id).said = false
    if (r.changed) log(`${name}: website updated in ${dir} (${r.articles} article${r.articles === 1 ? '' : 's'}, ${r.written.length} file${r.written.length === 1 ? '' : 's'} written, ${r.removed.length} removed)`)
    for (const w of r.warnings) if (r.changed) log(`${name}: ${w}`)
    // Articles still downloading: look again shortly.
    if (r.missing.length) scheduleSite(id, 60000)
  }
  if (r.changed && args['on-build']) await runHook(args['on-build'], dir, app.key)
}

function runHook (command, dir, key) {
  return new Promise((resolve) => {
    const child = spawn(command, { cwd: dir, shell: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ACADEMESE_SITE: dir, ACADEMESE_JOURNAL: key } })
    let out = ''
    child.stdout.on('data', (d) => { out += d })
    child.stderr.on('data', (d) => { out += d })
    child.on('error', (err) => { log('--on-build failed: ' + err.message); resolve() })
    child.on('close', (code) => {
      if (code) log(`--on-build exited with ${code}${out.trim() ? ':\n' + out.trim().slice(-2000) : ''}`)
      resolve()
    })
  })
}

if (sites.length) {
  host.onEvent((name, id) => { if (name === 'update' && id) scheduleSite(id) })
  for (const id of ids) scheduleSite(id, 0)
  // Now and then anyway: articles that were still downloading, a journal made public.
  setInterval(() => { for (const id of ids) scheduleSite(id, 0) }, 30 * 60 * 1000).unref()
}

if (args.serve) {
  const port = Number(args.serve)
  const served = sites.length === 1 ? sites[0] : null
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error('--serve needs a port number, such as --serve 8080.')
    process.exit(1)
  }
  if (!served) {
    console.error(sites.length ? '--serve serves one website; with several, point a web server such as Caddy at each folder.' : '--serve needs --site <folder>.')
    process.exit(1)
  }
  await fs.mkdir(served.dir, { recursive: true })
  createSiteServer(served.dir, { log }).listen(port, args['serve-host'], () => log(`serving ${served.dir} at http://${args['serve-host']}:${port}/`))
}

async function report () {
  for (const s of await host.list()) {
    const app = host.app(s.id)
    const files = app ? (await app.files()).length : 0
    log(`${s.label || (s.editor ? s.editor + '’s journal' : 'journal ' + s.id)}: ${s.status}, ${s.role === 'reader' ? 'not added as a seeder yet' : s.role}, ${files} article${files === 1 ? '' : 's'}, ${s.peers ?? 0} peer${s.peers === 1 ? '' : 's'}`)
  }
}
if (!args.quiet) {
  await report()
  setInterval(() => { report().catch((err) => log('status: ' + err.message)) }, 10 * 60 * 1000).unref()
}

let closing = false
async function shutdown () {
  if (closing) return
  closing = true
  log('closing…')
  const force = setTimeout(() => process.exit(1), 10000)
  force.unref()
  try { await host.close() } catch (err) { console.error(err.message) }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
// Keep running.
setInterval(() => {}, 1 << 30)
