// Worker side of the desktop app's main <-> worker link.
//
// Electron's main process forwards every /api request from the window to the
// Bare worker over Bare.IPC (wrapped in a FramedStream, so one write = one
// frame). This module answers them with lib/api.js and pushes events back.
// Bare-safe: no runtime built-ins; text encoding is passed in.
//
// Frame layout (both directions): [u32 big-endian header length][header JSON][body bytes]
//   main -> worker  { t: 'req', id, method, path, query, headers } + request body
//                   { t: 'shutdown' }
//   worker -> main  { t: 'res', id, status, headers, json? }       + response body (when no json)
//                   { t: 'event', name }                           ('update', 'ready', ...)
//                   { t: 'closed' }                                 (reply to shutdown)

export function encodeFrame (header, body, encode) {
  const h = encode(JSON.stringify(header))
  const out = new Uint8Array(4 + h.byteLength + (body ? body.byteLength : 0))
  new DataView(out.buffer).setUint32(0, h.byteLength)
  out.set(h, 4)
  if (body) out.set(body, 4 + h.byteLength)
  return out
}

export function decodeFrame (frame, decode) {
  const u8 = frame instanceof Uint8Array ? frame : new Uint8Array(frame)
  const len = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0)
  return { header: JSON.parse(decode(u8.subarray(4, 4 + len))), body: u8.subarray(4 + len) }
}

// Minimal query-string parser (no URLSearchParams dependency).
export function parseQuery (qs) {
  const map = new Map()
  for (const part of String(qs || '').replace(/^\?/, '').split('&')) {
    if (!part) continue
    const i = part.indexOf('=')
    const k = decodeURIComponent((i === -1 ? part : part.slice(0, i)).replace(/\+/g, ' '))
    const v = i === -1 ? '' : decodeURIComponent(part.slice(i + 1).replace(/\+/g, ' '))
    if (!map.has(k)) map.set(k, v)
  }
  return { get: (k) => (map.has(k) ? map.get(k) : null) }
}

/**
 * @param {object} o
 * @param {{ write(u8), on(event, fn) }} o.pipe  a framed duplex (FramedStream over Bare.IPC)
 * @param {object} o.api        from createApi()
 * @param {{ encode(str): Uint8Array, decode(u8): string }} o.codec
 * @param {() => Promise<void>} [o.onShutdown]
 */
export function serveRpc ({ pipe, api, codec, onShutdown = async () => {} }) {
  const send = (header, body) => pipe.write(encodeFrame(header, body, codec.encode))
  // Events carry the shelf they're about, if any: ('update', shelfId), ('shelves').
  const offEvent = api.onEvent((name, shelf) => send({ t: 'event', name, ...(shelf ? { shelf } : {}) }))

  pipe.on('data', async (frame) => {
    let msg
    try { msg = decodeFrame(frame, codec.decode) } catch { return } // not ours; ignore
    const { header, body } = msg

    if (header.t === 'shutdown') {
      offEvent()
      try { await onShutdown() } finally { send({ t: 'closed' }) }
      return
    }
    if (header.t !== 'req') return

    const out = await api.handle({
      method: header.method,
      path: header.path,
      params: parseQuery(header.query),
      headers: lowerKeys(header.headers),
      body: body.byteLength ? body : null,
      text: () => codec.decode(body)
    })
    if ('json' in out) send({ t: 'res', id: header.id, status: out.status, headers: out.headers, json: out.json })
    else send({ t: 'res', id: header.id, status: out.status, headers: out.headers }, out.body)
  })

  return { send, close: offEvent }
}

function lowerKeys (h) {
  const out = {}
  for (const [k, v] of Object.entries(h || {})) out[k.toLowerCase()] = v
  return out
}
