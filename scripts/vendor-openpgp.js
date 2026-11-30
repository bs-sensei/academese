// Copies OpenPGP.js's browser build into ui/vendor/openpgp so the page can
// check signatures with no CDN. Runs after `npm install` (postinstall).
// OpenPGP.js is LGPL-3.0-or-later; its licence is copied alongside.
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)
// fileURLToPath, not URL.pathname: on Windows the latter gives "/C:/…", which isn't a path.
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..')
const dest = path.join(root, 'ui', 'vendor', 'openpgp')

// Find the installed package on disk. Not require.resolve('openpgp/package.json'):
// OpenPGP.js 6 lists its entry points in "exports", which can hide package.json.
function findPackage () {
  let dir = root
  for (;;) {
    const candidate = path.join(dir, 'node_modules', 'openpgp')
    if (fs.existsSync(path.join(candidate, 'package.json'))) return candidate
    const up = path.dirname(dir)
    if (up === dir) break
    dir = up
  }
  // Fall back to Node's own lookup of the main entry, then walk up to the package folder.
  try {
    let d = path.dirname(require.resolve('openpgp'))
    while (!fs.existsSync(path.join(d, 'package.json')) && path.dirname(d) !== d) d = path.dirname(d)
    return d
  } catch (err) {
    console.warn(`[vendor-openpgp] openpgp was not found under ${path.join(root, 'node_modules')} (${err.code || err.message}).`)
    console.warn('[vendor-openpgp] Run `npm install` in this folder; signature checking will be unavailable in the page until then.')
    process.exit(0)
  }
}
const pkgDir = findPackage()

const src = path.join(pkgDir, 'dist', 'openpgp.min.mjs')
if (!fs.existsSync(src)) {
  console.warn(`[vendor-openpgp] found openpgp at ${pkgDir}, but not dist/openpgp.min.mjs in it; check its dist/ folder`)
  process.exit(0)
}
fs.mkdirSync(dest, { recursive: true })
fs.copyFileSync(src, path.join(dest, 'openpgp.min.mjs'))
for (const f of ['LICENSE', 'LICENSE.md', 'README.md']) {
  if (fs.existsSync(path.join(pkgDir, f))) { fs.copyFileSync(path.join(pkgDir, f), path.join(dest, f)); break }
}
const version = JSON.parse(fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8')).version
fs.writeFileSync(path.join(dest, 'VERSION'), `openpgp ${version} (LGPL-3.0-or-later)\n`)
console.log(`[vendor-openpgp] copied openpgp ${version} to ui/vendor/openpgp`)
