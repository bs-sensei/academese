// The desktop app's shelf worker, minus the Bare-specific glue.
//
// desktop/workers/shelf.mjs supplies the pipe, file access and ReviewApp; this
// module keeps the list of shelves (lib/shelves.js) and serves /api over the
// pipe. The first time, the list is empty and the page shows "Add a shelf".
// Bare-safe: no runtime built-ins. Tested under Node with DemoApp.
import { createShelfHost } from './shelves.js'
import { serveRpc } from './rpc-host.js'

/**
 * @param {object} o
 * @param {object} o.pipe          framed duplex to the main process
 * @param {object} o.codec         { encode(str), decode(u8) }
 * @param {() => Promise<object|null>} o.readConfig
 * @param {(cfg: object) => Promise<void>} o.writeConfig
 * @param {(o: { bootstrap: string|null, name: string|null, dir: string }) => Promise<object>} o.openShelf  resolves to a ready app
 * @param {string} [o.legacyDir]   where a single-shelf config from an older version kept its data
 * @param {() => string} [o.newDir]
 * @param {(msg: string) => void} [o.log]
 */
export async function startShelfWorker ({ pipe, codec, readConfig, writeConfig, openShelf, legacyDir = 'corestore', newDir, log = () => {} }) {
  const host = createShelfHost({ readConfig, writeConfig, openShelf, legacyDir, ...(newDir ? { newDir } : {}), log })

  serveRpc({
    pipe,
    api: host,
    codec,
    onShutdown: async () => {
      await host.close()
      log('shelves closed')
    }
  })

  await host.started
  log(`${host.ids().length} shelf/shelves in the list`)
  return host
}
