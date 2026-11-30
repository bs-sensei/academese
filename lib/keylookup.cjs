// Find an OpenPGP public key on the network. Node only (CommonJS, so the
// desktop app's Electron main process can require it too).
//
//   by fingerprint or key ID: keys.openpgp.org (VKS), then keyserver.ubuntu.com (HKP)
//   by email:                 the signer's own domain (WKD, advanced then direct),
//                             then keys.openpgp.org, then keyserver.ubuntu.com
//
// It only fetches. Checking that the key is the right one and that the
// signature holds is done by OpenPGP.js in the page (ui/pgp.mjs).
const crypto = require('crypto')

const DEFAULT_SERVERS = [
  { kind: 'vks', base: 'https://keys.openpgp.org' },
  { kind: 'hkp', base: 'https://keyserver.ubuntu.com' }
]
const FPR_RE = /^([0-9A-F]{40}|[0-9A-F]{64})$/
const KEYID_RE = /^[0-9A-F]{16}$/
const EMAIL_RE = /^([^\s@<>/?#]{1,64})@([^\s@<>/?#]{1,253})$/
// A public DNS name with a letters-only TLD: no IP literals, no single-label hosts.
const DOMAIN_RE = /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/
const PRIVATE_SUFFIXES = ['.local', '.localhost', '.internal', '.lan', '.home', '.corp', '.intranet']
const ARMOR_BEGIN = '-----BEGIN PGP PUBLIC KEY BLOCK-----'
const ARMOR_END = '-----END PGP PUBLIC KEY BLOCK-----'

class LookupError extends Error {
  constructor (message, status = 400) { super(message); this.status = status }
}

// z-base-32 (RFC 6189 alphabet), as WKD uses for the hashed local part.
const ZB32 = 'ybndrfg8ejkmcpqxot1uwisza345h769'
function zbase32 (buf) {
  let bits = 0
  let value = 0
  let out = ''
  for (const byte of buf) {
    value = (value << 8) | byte
    bits += 8
    while (bits >= 5) {
      out += ZB32[(value >>> (bits - 5)) & 31]
      bits -= 5
    }
  }
  if (bits > 0) out += ZB32[(value << (5 - bits)) & 31]
  return out
}

/** The two WKD URLs for an address, in the order clients should try them. */
function wkdUrls (email) {
  const m = EMAIL_RE.exec(String(email || '').trim())
  if (!m) throw new LookupError('That is not an email address.')
  const local = m[1]
  const domain = m[2].toLowerCase()
  if (!DOMAIN_RE.test(domain) || PRIVATE_SUFFIXES.some((s) => domain.endsWith(s))) {
    throw new LookupError('Keys can only be looked up on public domains.')
  }
  const hash = zbase32(crypto.createHash('sha1').update(local.toLowerCase()).digest())
  const l = encodeURIComponent(local)
  return {
    advanced: `https://openpgpkey.${domain}/.well-known/openpgpkey/${domain}/hu/${hash}?l=${l}`,
    direct: `https://${domain}/.well-known/openpgpkey/hu/${hash}?l=${l}`,
    hash
  }
}

function parseServers (spec) {
  // "vks:https://keys.openpgp.org,hkp:https://keyserver.ubuntu.com"
  if (!spec) return DEFAULT_SERVERS
  return String(spec).split(',').map((s) => s.trim()).filter(Boolean).map((s) => {
    const i = s.indexOf(':')
    const kind = s.slice(0, i)
    const base = s.slice(i + 1).replace(/\/+$/, '')
    if ((kind !== 'vks' && kind !== 'hkp') || !/^https:\/\//.test(base)) throw new Error('bad keyserver: ' + s)
    return { kind, base }
  })
}

function normalizeQuery (q) {
  if (q && q.fingerprint) {
    const fpr = String(q.fingerprint).replace(/\s+/g, '').replace(/^0x/i, '').toUpperCase()
    if (!FPR_RE.test(fpr)) throw new LookupError('That is not an OpenPGP fingerprint (40 or 64 hexadecimal characters).')
    return { fingerprint: fpr }
  }
  if (q && q.keyId) {
    const id = String(q.keyId).replace(/\s+/g, '').replace(/^0x/i, '').toUpperCase()
    if (!KEYID_RE.test(id)) throw new LookupError('That is not a 16-character key ID.')
    return { keyId: id }
  }
  if (q && q.email) {
    const email = String(q.email).trim()
    if (!EMAIL_RE.test(email)) throw new LookupError('That is not an email address.')
    return { email }
  }
  throw new LookupError('Give a fingerprint, a key ID or an email address.')
}

function candidates (query, servers) {
  const out = []
  if (query.email) {
    const w = wkdUrls(query.email)
    out.push({ kind: 'wkd', ref: query.email, url: w.advanced, binary: true })
    out.push({ kind: 'wkd', ref: query.email, url: w.direct, binary: true })
  }
  for (const s of servers) {
    let url
    if (s.kind === 'vks') {
      if (query.fingerprint) url = `${s.base}/vks/v1/by-fingerprint/${query.fingerprint}`
      else if (query.keyId) url = `${s.base}/vks/v1/by-keyid/${query.keyId}`
      else url = `${s.base}/vks/v1/by-email/${encodeURIComponent(query.email)}`
    } else {
      const search = query.fingerprint ? '0x' + query.fingerprint : query.keyId ? '0x' + query.keyId : query.email
      url = `${s.base}/pks/lookup?op=get&options=mr&search=${encodeURIComponent(search)}`
    }
    out.push({ kind: s.kind, ref: s.base, url, binary: false })
  }
  return out
}

async function readCapped (res, maxBytes) {
  const declared = Number(res.headers.get('content-length') || 0)
  if (declared > maxBytes) throw new LookupError('key too large')
  if (!res.body || !res.body.getReader) {
    const buf = Buffer.from(await res.arrayBuffer())
    if (buf.length > maxBytes) throw new LookupError('key too large')
    return buf
  }
  const reader = res.body.getReader()
  const chunks = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) { try { await reader.cancel() } catch {} throw new LookupError('key too large') }
    chunks.push(Buffer.from(value))
  }
  return Buffer.concat(chunks)
}

/**
 * @param {{ fingerprint?: string, keyId?: string, email?: string }} q
 * @param {object} [opts]  { fetch, servers, timeout (ms), maxBytes }
 * @returns {Promise<{ data: string, format: 'armored'|'binary', source: { kind, ref }, url: string }>}
 *          data is the armored text, or base64 for binary (WKD) keys
 */
async function lookupKey (q, opts = {}) {
  const fetchImpl = opts.fetch || globalThis.fetch
  const servers = opts.servers || parseServers(process.env.MANUAL_SHELF_KEYSERVERS)
  const timeout = opts.timeout || 10000
  const maxBytes = opts.maxBytes || 1024 * 1024
  const query = normalizeQuery(q)
  const misses = []

  for (const c of candidates(query, servers)) {
    const host = new URL(c.url).host
    try {
      const res = await fetchImpl(c.url, {
        headers: { accept: c.binary ? 'application/octet-stream' : 'application/pgp-keys, text/plain' },
        redirect: 'follow',
        signal: AbortSignal.timeout(timeout)
      })
      if (res.url && !res.url.startsWith('https://')) { misses.push(`${host}: redirected off HTTPS`); continue }
      if (res.status !== 200) { misses.push(`${host}: ${res.status === 404 ? 'not found' : 'HTTP ' + res.status}`); continue }
      const buf = await readCapped(res, maxBytes)
      if (c.binary) {
        // A binary key starts with a packet tag byte (high bit set).
        if (!buf.length || !(buf[0] & 0x80)) { misses.push(`${host}: not a key`); continue }
        return { data: buf.toString('base64'), format: 'binary', source: { kind: c.kind, ref: c.ref }, url: c.url }
      }
      const text = buf.toString('utf8')
      const start = text.indexOf(ARMOR_BEGIN)
      const end = text.indexOf(ARMOR_END)
      if (start === -1 || end === -1) { misses.push(`${host}: not a key`); continue }
      return { data: text.slice(start, end + ARMOR_END.length) + '\n', format: 'armored', source: { kind: c.kind, ref: c.ref }, url: c.url }
    } catch (err) {
      misses.push(`${host}: ${err.name === 'TimeoutError' ? 'timed out' : err.message}`)
    }
  }
  throw new LookupError('No key found. ' + misses.join('; '), 404)
}

module.exports = { lookupKey, wkdUrls, zbase32, parseServers, normalizeQuery, LookupError, DEFAULT_SERVERS }
