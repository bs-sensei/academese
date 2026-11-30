// Local web UI server: an HTTP adapter around lib/api.js. Node only.
//
// It binds to 127.0.0.1 only, and because this process holds your signing key
// it also defends against other websites talking to it through your browser:
//   - the Host header must be localhost/127.0.0.1 (blocks DNS rebinding)
//   - every write needs an `X-Manual-Reviews: 1` header, which a cross-origin
//     page can't send without a CORS preflight that this server never approves
import http from 'node:http'
import fs from 'node:fs/promises'
import { MIME, PAGE_CSP, UPLOAD_LIMIT, PREVIEW_LIMIT } from './api.js'
import { singleShelfHost } from './shelves.js'
import keylookup from './keylookup.cjs'
import zenodo from './zenodo.cjs'

export { explainReason } from './api.js'

const INDEX = new URL('../ui/index.html', import.meta.url)
// Page scripts served next to index.html (bibtex.mjs is the shared parser in lib/).
const UI_MODULES = new Map([['pgp.mjs', new URL('../ui/pgp.mjs', import.meta.url)], ['bibtex.mjs', new URL('./bibtex.js', import.meta.url)]])
const VENDOR = new URL('../ui/vendor/', import.meta.url)

/**
 * @param {object} hostOrApp  a shelf host from lib/shelves.js, or one open app
 * @param {object} [opts]
 * @param {(q: object) => Promise<object>} [opts.lookupKey]  key lookup (tests pass a fake)
 * @param {typeof fetch} [opts.zenodoFetch]  fetch for Zenodo (tests pass a fake)
 */
export function createServer (hostOrApp, opts = {}) {
  const lookupKey = opts.lookupKey || ((q) => keylookup.lookupKey(q))
  const zenodoFetch = opts.zenodoFetch
  const shelves = hostOrApp.isShelfHost ? hostOrApp : singleShelfHost(hostOrApp)
  const clients = new Set()
  const offEvent = shelves.onEvent((name, shelf) => {
    for (const res of clients) res.write(`event: ${name}\ndata: ${JSON.stringify(shelf ? { shelf } : {})}\n\n`)
  })

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      if (!res.headersSent) send(res, { status: err.status || 500, headers: {}, json: { error: err.message } })
      else res.end()
    })
  })

  const heartbeat = setInterval(() => { for (const res of clients) res.write(': keepalive\n\n') }, 25000)
  server.on('close', () => { clearInterval(heartbeat); offEvent() })
  server.shelves = shelves

  async function handle (req, res) {
    const port = server.address().port
    const host = req.headers.host || ''
    if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}`) {
      throw Object.assign(new Error('This server only answers on localhost.'), { status: 421 })
    }
    const url = new URL(req.url, `http://${host}`)

    if (req.method !== 'GET' && req.method !== 'HEAD' && req.headers['x-manual-reviews'] !== '1') {
      throw Object.assign(new Error('Missing X-Manual-Reviews header.'), { status: 403 })
    }

    if (req.method === 'GET' && url.pathname === '/') {
      const html = await fs.readFile(INDEX)
      res.writeHead(200, {
        'content-type': 'text/html; charset=utf-8',
        'cache-control': 'no-store',
        'x-frame-options': 'DENY',
        'content-security-policy': PAGE_CSP
      })
      return res.end(html)
    }

    if (req.method === 'GET' && url.pathname.startsWith('/vendor/')) return serveVendor(url.pathname, res)
    // The journal's own images, kept next to index.html (logo, favicon).
    if (req.method === 'GET' && UI_IMAGE.test(url.pathname)) return serveUiImage(url.pathname.slice(1), res)
    if (req.method === 'GET' && UI_MODULES.has(url.pathname.slice(1))) {
      const data = await fs.readFile(UI_MODULES.get(url.pathname.slice(1)))
      res.writeHead(200, { 'content-type': MIME.mjs, 'content-length': data.byteLength, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' })
      return res.end(data)
    }

    // Key lookup needs the network, so it lives here (Node), not in api.js.
    if (req.method === 'POST' && url.pathname === '/api/pgp/lookup') {
      let q
      try { q = JSON.parse((await readBody(req, 4096)).toString('utf8') || '{}') } catch { q = null }
      try {
        return send(res, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, json: await lookupKey(q || {}) })
      } catch (err) {
        return send(res, { status: err.status || 502, headers: { 'content-type': 'application/json' }, json: { error: err.message } })
      }
    }

    // Depositing on Zenodo needs the network too. The editor's token passes
    // through to Zenodo and is not kept.
    if (req.method === 'POST' && url.pathname === '/api/zenodo/deposit') {
      const body = await readBody(req, UPLOAD_LIMIT + 256 * 1024)
      try {
        return send(res, { status: 200, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, json: await zenodo.handleDeposit(body, { fetch: zenodoFetch }) })
      } catch (err) {
        return send(res, { status: err.status || 502, headers: { 'content-type': 'application/json' }, json: { error: err.message, draft: err.draft || null } })
      }
    }

    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', connection: 'keep-alive' })
      res.write('event: hello\ndata: {}\n\n')
      clients.add(res)
      req.on('close', () => clients.delete(res))
      return
    }

    const body = req.method === 'GET' || req.method === 'HEAD' ? null : await readBody(req, UPLOAD_LIMIT + PREVIEW_LIMIT)
    const out = await shelves.handle({
      method: req.method,
      path: url.pathname,
      params: url.searchParams,
      headers: req.headers,
      body,
      text: () => (body ? body.toString('utf8') : '')
    })
    send(res, out)
  }

  return server
}

function send (res, out) {
  const data = 'json' in out ? Buffer.from(JSON.stringify(out.json)) : Buffer.from(out.body.buffer, out.body.byteOffset, out.body.byteLength)
  res.writeHead(out.status, { ...out.headers, 'content-length': data.byteLength })
  res.end(data)
}

const UI_IMAGE = /^\/[A-Za-z0-9_-][A-Za-z0-9._-]*\.(jpe?g|png|webp|gif|svg|ico)$/
async function serveUiImage (name, res) {
  let data
  try { data = await fs.readFile(new URL('../ui/' + name, import.meta.url)) } catch { throw Object.assign(new Error('Not found'), { status: 404 }) }
  const ext = name.split('.').pop().toLowerCase()
  res.writeHead(200, {
    'content-type': ext === 'ico' ? 'image/x-icon' : MIME[ext] || 'application/octet-stream',
    'content-length': data.byteLength,
    'cache-control': 'no-cache',
    'x-content-type-options': 'nosniff',
    ...(ext === 'svg' ? { 'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'" } : {})
  })
  res.end(data)
}

// Third-party browser code (pdf.js) shipped in ui/vendor/.
async function serveVendor (pathname, res) {
  const rel = decodeURIComponent(pathname.slice('/vendor/'.length))
  if (!/^[A-Za-z0-9._\-/]+$/.test(rel) || rel.split('/').some((p) => p === '..' || p === '')) {
    throw Object.assign(new Error('Not found'), { status: 404 })
  }
  const ext = rel.split('.').pop()
  let data
  try { data = await fs.readFile(new URL(rel, VENDOR)) } catch { throw Object.assign(new Error('Not found'), { status: 404 }) }
  res.writeHead(200, {
    'content-type': MIME[ext] || 'application/octet-stream',
    'content-length': data.byteLength,
    'cache-control': 'public, max-age=86400',
    'x-content-type-options': 'nosniff'
  })
  res.end(data)
}

async function readBody (req, limit) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) throw Object.assign(new Error('That file is too large.'), { status: 413 })
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
