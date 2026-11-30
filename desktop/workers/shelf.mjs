// Bare worker: owns the shelves (each a Corestore, Autobase, Hyperdrive and
// Hyperswarm). Started by electron/main.js with PearRuntime.run(this file, [storageDir]).
// All logic lives in ../lib/shelf-worker.js; this file only wires in Bare.
//
// Layout of storageDir:  shelf.json (the list), shelves/<id>/ (one per shelf),
// and corestore/ for a shelf set up by a single-shelf version of the app.
import FramedStream from 'framed-stream'
import fs from 'bare-fs/promises'
import path from 'bare-path'
import b4a from 'b4a'
import goodbye from 'graceful-goodbye'
import { ReviewApp } from '../lib/app.js'
import { startShelfWorker } from '../lib/shelf-worker.js'

const log = (msg) => console.log('[shelf] ' + msg)

async function main () {
  const storage = Bare.argv[2]
  if (!storage) throw new Error('missing storage directory argument')
  await fs.mkdir(storage, { recursive: true })
  const configFile = path.join(storage, 'shelf.json')

  const host = await startShelfWorker({
    pipe: new FramedStream(Bare.IPC),
    codec: { encode: (s) => b4a.from(s), decode: (u8) => b4a.toString(u8) },
    readConfig: async () => JSON.parse(b4a.toString(await fs.readFile(configFile))),
    writeConfig: async (cfg) => {
      // Write then rename, so a crash can't leave a half-written config.
      await fs.writeFile(configFile + '.tmp', JSON.stringify(cfg, null, 2))
      await fs.rename(configFile + '.tmp', configFile)
    },
    openShelf: ({ bootstrap, name, dir, mirror }) => new ReviewApp(path.join(storage, dir), { bootstrap, name, mirror: !!mirror, log }).ready(),
    legacyDir: 'corestore',
    log
  })

  // Close the shelves cleanly if the process is told to stop some other way.
  goodbye(() => host.close())

  log('ready, storage at ' + storage)
}

main().catch((err) => {
  console.error('[shelf] failed to start: ' + (err && err.stack ? err.stack : err))
})
