// Copies the code shared with the web version into this app, so the desktop
// package is self-contained:
//   ../lib  -> lib/        (shelf logic; runs in the Bare worker)
//   ../ui   -> renderer/   (the page and pdf.js)
// Runs automatically before `npm start`, `npm run package` and `npm run make`.
// Edit the originals, not the copies.
const fs = require('fs')
const path = require('path')

const here = path.join(__dirname, '..')
const shared = path.join(here, '..')

// Node-only files the worker never loads.
const SKIP_LIB = new Set(['server.js', 'demo-app.js', 'site-writer.js', 'site-server.js'])

function copyDir (from, to, skip = new Set()) {
  fs.rmSync(to, { recursive: true, force: true })
  fs.mkdirSync(to, { recursive: true })
  for (const entry of fs.readdirSync(from, { withFileTypes: true })) {
    if (skip.has(entry.name)) continue
    const src = path.join(from, entry.name)
    const dst = path.join(to, entry.name)
    if (entry.isDirectory()) copyDir(src, dst)
    else fs.copyFileSync(src, dst)
  }
}

copyDir(path.join(shared, 'lib'), path.join(here, 'lib'), SKIP_LIB)
// The shared code is ES modules; this app's package.json is CommonJS.
fs.writeFileSync(path.join(here, 'lib', 'package.json'), JSON.stringify({ type: 'module' }, null, 2) + '\n')
fs.writeFileSync(path.join(here, 'lib', 'README.md'), 'Copied from ../../lib by scripts/sync-shared.js. Edit the originals.\n')

copyDir(path.join(shared, 'ui'), path.join(here, 'renderer'))
// The page loads the BibTeX parser as /bibtex.mjs, as the web server serves it.
fs.copyFileSync(path.join(shared, 'lib', 'bibtex.js'), path.join(here, 'renderer', 'bibtex.mjs'))

// OpenPGP.js for signature checking: use the web version's vendored copy if
// it exists, otherwise this app's own node_modules.
const pgpDest = path.join(here, 'renderer', 'vendor', 'openpgp')
if (!fs.existsSync(path.join(pgpDest, 'openpgp.min.mjs'))) {
  const local = path.join(here, 'node_modules', 'openpgp', 'dist', 'openpgp.min.mjs')
  if (fs.existsSync(local)) {
    fs.mkdirSync(pgpDest, { recursive: true })
    fs.copyFileSync(local, path.join(pgpDest, 'openpgp.min.mjs'))
    const lic = path.join(here, 'node_modules', 'openpgp', 'LICENSE')
    if (fs.existsSync(lic)) fs.copyFileSync(lic, path.join(pgpDest, 'LICENSE'))
  } else {
    console.warn('openpgp not found: signature checking will be unavailable. Run npm install.')
  }
}
fs.writeFileSync(path.join(here, 'renderer', 'README.md'), 'Copied from ../../ui by scripts/sync-shared.js. Edit the originals.\n')

console.log('synced shared lib/ and ui/ into the desktop app')
