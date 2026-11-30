#!/usr/bin/env node
// Local web UI. One copy can follow several shelves; add more from the page.
//
//   Start your own shelf:   node web.js --storage ./data/sam --name Sam
//   Join a friend's shelf:  node web.js --storage ./data/priya --join <shelf key>
//   Try it with no P2P:     node web.js --demo [--as owner|priya|marcus|guest] [--size 300]
//     The demo has two shelves (Sam's, which you see as --as, and Rosa's, where
//     you're a reviewer or the editor). It is saved in ./data/demo (change with
//     --demo-dir); start over with --fresh. Run two at once (e.g. --as owner and
//     --as priya --port 4748) to watch them sync.
//   Members who want to seed everything:  add --mirror (default: previews up front, manuals on open)
//
// The list of shelves is kept in <storage>.json; each shelf's data in <storage>/shelves/.
// Then open the printed http://127.0.0.1:<port> address.
import fs from 'node:fs/promises'
import nodePath from 'node:path'
import { parseArgs } from 'node:util'
import { createServer } from './lib/server.js'
import { createShelfHost } from './lib/shelves.js'

const { values: args } = parseArgs({
  options: {
    storage: { type: 'string', default: './data/default' },
    join: { type: 'string' },
    name: { type: 'string' },
    port: { type: 'string', default: '4747' },
    demo: { type: 'boolean', default: false },
    as: { type: 'string', default: 'owner' },
    size: { type: 'string', default: '300' },
    'demo-dir': { type: 'string', default: './data/demo' },
    fresh: { type: 'boolean', default: false },
    mirror: { type: 'boolean', default: false }
  }
})

// Write then rename, so a crash can't leave a half-written list.
const jsonFile = (file) => ({
  read: async () => JSON.parse(await fs.readFile(file, 'utf8')),
  write: async (cfg) => {
    await fs.mkdir(nodePath.dirname(file), { recursive: true })
    await fs.writeFile(file + '.tmp', JSON.stringify(cfg, null, 2))
    await fs.rename(file + '.tmp', file)
  }
})

let host
if (args.demo) {
  const { DemoApp } = await import('./lib/demo-app.js')
  const root = args['demo-dir']
  if (args.fresh) await fs.rm(root, { recursive: true, force: true })
  const list = jsonFile(nodePath.join(root, 'shelves.json'))
  // Sam's shelf (seen as --as) lives in the demo dir itself; Rosa's next to it,
  // where you're a reviewer (or her editor, if you're a reviewer on Sam's).
  const other = args.as === 'owner' ? 'priya' : 'owner'
  const demoApp = ({ dir, name }) => {
    const abs = nodePath.join(root, dir)
    if (dir === '.') return new DemoApp({ as: args.as, size: Number(args.size), dir: abs }).ready()
    if (dir === 'shelves/workshop') return new DemoApp({ as: other, size: 24, dir: abs, variant: 'workshop' }).ready()
    return new DemoApp({ as: 'owner', size: 0, dir: abs, variant: 'empty', ownerName: name }).ready()
  }
  const firstRun = !(await list.read().catch(() => null))
  host = createShelfHost({
    readConfig: list.read,
    writeConfig: list.write,
    openShelf: demoApp,
    newDir: () => 'shelves/new-' + Date.now().toString(36),
    initial: firstRun
      ? [{ entry: { dir: '.' }, app: await demoApp({ dir: '.' }) }, { entry: { dir: 'shelves/workshop' }, app: await demoApp({ dir: 'shelves/workshop' }) }]
      : [],
    joinRefusal: 'The demo can’t join journals over the network. Run Academese without --demo to join a real one.'
  })
} else {
  const { ReviewApp } = await import('./lib/app.js')
  const root = args.storage.replace(/\/+$/, '')
  const list = jsonFile(root + '.json')
  host = createShelfHost({
    readConfig: list.read,
    writeConfig: list.write,
    // A list saved by an older single-shelf version kept its data in <storage> itself.
    legacyDir: '.',
    openShelf: ({ bootstrap, name, dir, mirror }) => new ReviewApp(nodePath.join(root, dir), { bootstrap, name, mirror: args.mirror || !!mirror, log: (m) => console.log('[journal] ' + m) }).ready(),
    log: (msg) => console.log(msg)
  })
  await host.started
  const shelves = await host.list()
  if (args.join && !shelves.some((s) => s.key === args.join.trim().toLowerCase())) await host.add({ mode: 'join', key: args.join })
  else if (!shelves.length && !args.join) await host.add({ mode: 'create', name: args.name || 'Editor' })
}
await host.started

const server = createServer(host)
server.listen(Number(args.port), '127.0.0.1', async () => {
  const { port } = server.address()
  console.log(`${args.demo ? `Demo (viewing Sam's journal as ${args.as})` : 'Academese'} at http://127.0.0.1:${port}`)
  if (args.demo) console.log(`Saved in ${args['demo-dir']}. Changes survive restarts; run with --fresh to start over.`)
  else for (const s of await host.list()) console.log(`  ${s.role === 'editor' ? 'Editing' : 'Following'} journal ${s.key}`)
})

// Close cleanly so every write is flushed to disk. Live-update connections
// would otherwise keep the server open, so drop them first.
let closing = false
async function shutdown () {
  if (closing) return
  closing = true
  console.log('Closing...')
  const force = setTimeout(() => { console.error('Close timed out; exiting.'); process.exit(1) }, 10000)
  force.unref()
  server.closeAllConnections()
  server.close()
  try { await host.close() } catch (err) { console.error('Error while closing:', err.message) }
  process.exit(0)
}
process.on('SIGINT', shutdown)
process.on('SIGTERM', shutdown)
