// Main-process side of the main <-> shelf worker link. See lib/rpc-host.js
// for the frame layout. Node/Electron only (CommonJS).

function encodeFrame (header, body) {
  const h = Buffer.from(JSON.stringify(header))
  const out = Buffer.alloc(4 + h.length + (body ? body.byteLength : 0))
  out.writeUInt32BE(h.length, 0)
  h.copy(out, 4)
  if (body) Buffer.from(body.buffer, body.byteOffset, body.byteLength).copy(out, 4 + h.length)
  return out
}

function decodeFrame (frame) {
  const buf = Buffer.isBuffer(frame) ? frame : Buffer.from(frame.buffer, frame.byteOffset, frame.byteLength)
  const len = buf.readUInt32BE(0)
  return { header: JSON.parse(buf.subarray(4, 4 + len).toString('utf8')), body: buf.subarray(4 + len) }
}

/**
 * @param {{ write(buf), on(event, fn) }} pipe  a framed duplex to the worker
 */
function createRpcClient (pipe, { timeout = 120000 } = {}) {
  let nextId = 1
  const pending = new Map()
  const listeners = new Set()
  let closedWaiter = null

  pipe.on('data', (frame) => {
    let msg
    try { msg = decodeFrame(frame) } catch { return }
    const { header, body } = msg
    if (header.t === 'res') {
      const p = pending.get(header.id)
      if (!p) return
      pending.delete(header.id)
      clearTimeout(p.timer)
      p.resolve({ status: header.status, headers: header.headers || {}, json: header.json, body: 'json' in header ? null : body })
    } else if (header.t === 'event') {
      for (const fn of listeners) fn(header.name, header.shelf || null)
    } else if (header.t === 'closed' && closedWaiter) {
      closedWaiter()
    }
  })

  // If the worker goes away, fail whatever is in flight instead of hanging.
  const failAll = (why) => {
    for (const [id, p] of pending) { clearTimeout(p.timer); p.reject(new Error(why)); pending.delete(id) }
    if (closedWaiter) closedWaiter()
  }
  pipe.on('close', () => failAll('The shelf worker stopped.'))
  pipe.on('error', (err) => failAll('The shelf worker failed: ' + err.message))

  return {
    request ({ method, path, query = '', headers = {} }, body = null) {
      const id = nextId++
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { pending.delete(id); reject(new Error('The shelf worker did not answer in time.')) }, timeout)
        pending.set(id, { resolve, reject, timer })
        pipe.write(encodeFrame({ t: 'req', id, method, path, query, headers }, body))
      })
    },

    onEvent (fn) { listeners.add(fn); return () => listeners.delete(fn) },

    // Ask the worker to close the shelf cleanly (flushes writes to disk).
    shutdown (ms = 8000) {
      return new Promise((resolve) => {
        const t = setTimeout(resolve, ms)
        closedWaiter = () => { clearTimeout(t); closedWaiter = null; resolve() }
        try { pipe.write(encodeFrame({ t: 'shutdown' })) } catch { closedWaiter() }
      })
    }
  }
}

module.exports = { createRpcClient, encodeFrame, decodeFrame }
