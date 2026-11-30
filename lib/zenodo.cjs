// Deposit an article on Zenodo and get a DOI for it. Node only (CommonJS, so
// the desktop app's Electron main process can require it too).
//
// Zenodo is CERN's free research repository. Every record published there
// gets a DOI registered with DataCite. This uses its REST deposit API:
//   1. create an empty deposition
//   2. upload the file into its bucket
//   3. set the metadata (title, authors, abstract, license, journal...)
//   4. publish it, which registers the DOI
// Publishing on Zenodo is public and can't be undone (a published record can
// be edited, not deleted), so the page asks the editor to confirm first.
//
// The page builds the metadata from the article's BibTeX and sends it here
// with the file and the editor's personal access token. The token is used for
// these four requests and kept nowhere.
//
// Request body sent to /api/zenodo/deposit, binary:
//   [u32 big-endian length of the header][header JSON][the file's bytes]
//   header: { token, sandbox, filename, metadata }

const HOSTS = { live: 'https://zenodo.org', sandbox: 'https://sandbox.zenodo.org' }
const MAX_HEADER = 256 * 1024
const MAX_FILE = 200 * 1024 * 1024
const TOKEN_RE = /^[A-Za-z0-9._~-]{20,200}$/

class ZenodoError extends Error {
  constructor (message, status = 502, extra = {}) { super(message); this.status = status; Object.assign(this, extra) }
}

/** Split the request body into its header and the file. */
function readRequest (body) {
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(body || [])
  if (buf.length < 4) throw new ZenodoError('Nothing was sent.', 400)
  const len = buf.readUInt32BE(0)
  if (len < 2 || len > MAX_HEADER || 4 + len > buf.length) throw new ZenodoError('That request is not in the expected format.', 400)
  let header
  try { header = JSON.parse(buf.subarray(4, 4 + len).toString('utf8')) } catch { throw new ZenodoError('That request is not in the expected format.', 400) }
  const data = buf.subarray(4 + len)
  if (!data.length) throw new ZenodoError('The article’s file is empty.', 400)
  if (data.length > MAX_FILE) throw new ZenodoError('That file is too large to send from here; upload it on zenodo.org instead.', 413)
  return { header, data }
}

const UPLOAD_TYPES = new Set(['publication'])

// Only what Zenodo's deposit metadata accepts, checked here so that a mistake
// gives a clear message before anything is created on Zenodo.
function cleanMetadata (m) {
  if (!m || typeof m !== 'object') throw new ZenodoError('The article’s details are missing.', 400)
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  const title = str(m.title, 1000)
  if (!title) throw new ZenodoError('The article needs a title in its BibTeX.', 400)
  const creators = (Array.isArray(m.creators) ? m.creators : []).map((c) => ({
    name: str(c && c.name, 300),
    ...(c && c.orcid ? { orcid: str(c.orcid, 19) } : {}),
    ...(c && c.affiliation ? { affiliation: str(c.affiliation, 300) } : {})
  })).filter((c) => c.name)
  if (!creators.length) throw new ZenodoError('Zenodo needs at least one author. Add an author field to the article’s BibTeX.', 400)
  const date = str(m.publication_date, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new ZenodoError('Zenodo needs a publication date. Add a year to the article’s BibTeX.', 400)
  const out = {
    upload_type: UPLOAD_TYPES.has(m.upload_type) ? m.upload_type : 'publication',
    publication_type: 'article',
    title,
    creators,
    description: str(m.description, 50000) || title,
    publication_date: date,
    access_right: 'open',
    license: str(m.license, 40) || 'cc-by-4.0'
  }
  for (const k of ['journal_title', 'journal_volume', 'journal_issue', 'journal_pages', 'notes', 'language', 'version']) {
    const v = str(m[k], 2000)
    if (v) out[k] = v
  }
  if (Array.isArray(m.keywords)) {
    const kw = m.keywords.map((k) => str(k, 200)).filter(Boolean).slice(0, 50)
    if (kw.length) out.keywords = kw
  }
  if (Array.isArray(m.communities)) {
    const cs = m.communities.map((c) => str(c && c.identifier, 100)).filter((c) => /^[a-z0-9_-]+$/.test(c))
    if (cs.length) out.communities = cs.map((identifier) => ({ identifier }))
  }
  if (Array.isArray(m.related_identifiers)) {
    const ri = m.related_identifiers
      .map((r) => ({ identifier: str(r && r.identifier, 500), relation: str(r && r.relation, 40), ...(r && r.resource_type ? { resource_type: str(r.resource_type, 40) } : {}) }))
      .filter((r) => /^https?:\/\//.test(r.identifier) && /^[A-Za-z]+$/.test(r.relation))
    if (ri.length) out.related_identifiers = ri
  }
  return out
}

/**
 * Create, upload, describe and publish. Resolves to { doi, url, record, sandbox }.
 * @param {object} o
 * @param {string} o.token        a Zenodo personal access token (deposit:write and deposit:actions)
 * @param {boolean} [o.sandbox]   use sandbox.zenodo.org (for trying it out; its DOIs don't resolve)
 * @param {string} o.filename
 * @param {object} o.metadata     Zenodo deposit metadata (see cleanMetadata)
 * @param {Uint8Array} o.data     the file
 * @param {typeof fetch} [o.fetch]
 */
async function deposit ({ token, sandbox = false, filename, metadata, data, fetch: fetchImpl = globalThis.fetch }) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token.trim())) {
    throw new ZenodoError('Paste a Zenodo personal access token (from zenodo.org: your name → Applications → Personal access tokens).', 400)
  }
  token = token.trim()
  const meta = cleanMetadata(metadata)
  const name = String(filename || 'article.pdf').split('/').pop().replace(/[^A-Za-z0-9._ -]/g, '-') || 'article.pdf'
  const base = sandbox ? HOSTS.sandbox : HOSTS.live
  const auth = { authorization: 'Bearer ' + token }

  async function call (step, url, init, timeout = 60000) {
    let res
    try {
      res = await fetchImpl(url, { ...init, headers: { ...auth, ...(init.headers || {}) }, signal: AbortSignal.timeout(timeout) })
    } catch (err) {
      throw new ZenodoError(`Couldn’t reach Zenodo (${step}): ${err.name === 'TimeoutError' ? 'it took too long' : err.message}.`, 504)
    }
    const text = await res.text()
    let body = null
    try { body = text ? JSON.parse(text) : null } catch {}
    if (!res.ok) throw new ZenodoError(explain(step, res.status, body), res.status === 401 || res.status === 403 ? 401 : 502)
    return body || {}
  }

  const created = await call('creating the record', `${base}/api/deposit/depositions`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}'
  })
  const id = created.id
  const bucket = created.links && created.links.bucket
  const draft = (created.links && (created.links.html || created.links.latest_draft_html)) || (id ? `${base}/deposit/${id}` : null)
  if (!id || !bucket || !String(bucket).startsWith(base + '/')) throw new ZenodoError('Zenodo’s answer wasn’t what was expected; nothing was published.')

  try {
    await call('uploading the file', `${bucket}/${encodeURIComponent(name)}`, {
      method: 'PUT', headers: { 'content-type': 'application/octet-stream' }, body: data
    }, 600000)
    await call('setting the details', `${base}/api/deposit/depositions/${id}`, {
      method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ metadata: meta })
    })
    const published = await call('publishing', `${base}/api/deposit/depositions/${id}/actions/publish`, { method: 'POST' })
    const doi = published.doi || (published.metadata && (published.metadata.doi || (published.metadata.prereserve_doi && published.metadata.prereserve_doi.doi)))
    if (!doi) throw new ZenodoError('Zenodo published the record but didn’t say its DOI. Look it up on Zenodo.', 502)
    const record = (published.links && (published.links.record_html || published.links.html || published.links.latest_html)) || `${base}/records/${id}`
    return { doi, url: 'https://doi.org/' + doi, record, sandbox: !!sandbox }
  } catch (err) {
    // The draft stays on Zenodo; say where, so it can be finished or deleted there.
    if (draft) err.message += ` A draft was left on Zenodo: ${draft}. Finish or delete it there before trying again.`
    err.draft = draft
    throw err
  }
}

function explain (step, status, body) {
  const msg = body && (body.message || body.error_description)
  const fields = body && Array.isArray(body.errors) ? body.errors.map((e) => [e.field, Array.isArray(e.messages) ? e.messages.join(' ') : e.message].filter(Boolean).join(': ')).filter(Boolean) : []
  if (status === 401) return 'Zenodo didn’t accept the access token. Check it, and that it has the deposit:write and deposit:actions scopes.'
  if (status === 403) return 'Zenodo refused: the access token is missing the deposit:write and deposit:actions scopes, or can’t use that community.'
  if (status === 429) return 'Zenodo is limiting requests right now. Try again in a minute.'
  return `Zenodo refused while ${step} (${status})${msg ? ': ' + msg : ''}${fields.length ? ' ' + fields.join('; ') : ''}`.trim()
}

/** Handle the body of POST /api/zenodo/deposit. */
async function handleDeposit (body, { fetch: fetchImpl } = {}) {
  const { header, data } = readRequest(body)
  return deposit({ token: header.token, sandbox: header.sandbox === true, filename: header.filename, metadata: header.metadata, data, ...(fetchImpl ? { fetch: fetchImpl } : {}) })
}

module.exports = { deposit, handleDeposit, readRequest, cleanMetadata, ZenodoError, HOSTS }
