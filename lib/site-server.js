// A small static web server for a journal's public website (seed.js --serve).
// Node only. It serves one folder read-only: directories as their index.html,
// correct types and status codes (Google Scholar asks for real 404s), and
// nothing outside the folder. Put Caddy or nginx in front of it for HTTPS, or
// let one of them serve the folder directly instead.
import http from 'node:http'
import fs from 'node:fs/promises'
import nodePath from 'node:path'

const TYPES = {
  html: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  xml: 'application/xml; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  bib: 'application/x-bibtex; charset=utf-8',
  pdf: 'application/pdf',
  woff: 'font/woff',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  svg: 'image/svg+xml',
  webp: 'image/webp',
  ico: 'image/x-icon'
}

/**
 * @param {string} dir  the site folder
 * @param {object} [o]
 * @param {(msg: string) => void} [o.log]
 */
export function createSiteServer (dir, { log = () => {} } = {}) {
  const root = nodePath.resolve(dir)
  return http.createServer((req, res) => {
    serve(root, req, res).catch((err) => {
      log('website: ' + err.message)
      if (!res.headersSent) { res.writeHead(500, { 'content-type': TYPES.txt }); res.end('Server error\n') } else res.end()
    })
  })
}

async function serve (root, req, res) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { allow: 'GET, HEAD', 'content-type': TYPES.txt })
    return res.end('Method not allowed\n')
  }
  let pathname
  try { pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname) } catch { return notFound(res) }
  const parts = pathname.split('/').filter(Boolean)
  // Our own bookkeeping, dotfiles (.git) and anything climbing out stay private.
  if (parts.some((p) => p.startsWith('.') || p.includes('\\') || p.includes('\0'))) return notFound(res)
  let file = nodePath.join(root, ...parts)
  if (file !== root && !file.startsWith(root + nodePath.sep)) return notFound(res)

  let st = await fs.stat(file).catch(() => null)
  if (st && st.isDirectory()) {
    // /articles/12 -> /articles/12/, so relative links inside resolve.
    if (!pathname.endsWith('/')) {
      res.writeHead(301, { location: pathname + '/' })
      return res.end()
    }
    file = nodePath.join(file, 'index.html')
    st = await fs.stat(file).catch(() => null)
  }
  if (!st || !st.isFile()) return notFound(res)

  const ext = nodePath.extname(file).slice(1).toLowerCase()
  const headers = {
    'content-type': TYPES[ext] || 'application/octet-stream',
    'content-length': st.size,
    'last-modified': st.mtime.toUTCString(),
    'x-content-type-options': 'nosniff',
    'cache-control': ext === 'html' || ext === 'xml' || ext === 'txt' ? 'no-cache' : 'public, max-age=3600'
  }
  const since = Date.parse(req.headers['if-modified-since'] || '')
  if (since && Math.floor(st.mtimeMs / 1000) * 1000 <= since) {
    res.writeHead(304, { 'last-modified': headers['last-modified'] })
    return res.end()
  }
  res.writeHead(200, headers)
  if (req.method === 'HEAD') return res.end()
  const fh = await fs.open(file)
  try {
    const stream = fh.createReadStream()
    await new Promise((resolve, reject) => { stream.on('error', reject); res.on('close', resolve); stream.pipe(res) })
  } finally {
    await fh.close().catch(() => {})
  }
}

function notFound (res) {
  res.writeHead(404, { 'content-type': TYPES.html })
  res.end('<!DOCTYPE html><meta charset="utf-8"><title>Not found</title><p>There’s nothing at this address. <a href="/">Go to the journal’s home page</a>.</p>\n')
}
