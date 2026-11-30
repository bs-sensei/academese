// Several shelves in one app.
//
// Each shelf is a separate ReviewApp (its own storage, Autobase, drive and
// swarm) with its own copy of the API from api.js. This host keeps the list,
// opens them, and routes requests:
//
//   GET  /api/shelves                 the list, with your role on each
//   POST /api/shelves                 { mode: 'create', name } or { mode: 'join', key }
//   POST /api/shelves/rename          { id, label }   (a local name, only you see it)
//   POST /api/shelves/remove          { id }          (forgets it; its data stays on disk)
//   *    /api/s/<id>/<route>          that shelf's /api/<route>
//
// A shelf's id is the first 16 hex characters of its key. Events are
// ('update', id) when a shelf changes and ('shelves') when the list does.
// Bare-safe: no runtime built-ins, so the desktop worker can use it too.
import { createApi, ApiError, JSON_LIMIT } from './api.js'

const KEY_RE = /^[0-9a-f]{64}$/
const ID_RE = /^[0-9a-f]{16}$/
const LABEL_MAX = 60

export const idOf = (key) => key.slice(0, 16)

/**
 * The saved list: { version: 2, shelves: [{ key, dir, label, addedAt }], removed: [{ key, dir }] }.
 * `removed` remembers where shelves you took off the list keep their data, so
 * adding one back (by its key) reopens the same data, and the same writer key.
 * A single-shelf config from before ({ baseKey }) becomes one entry whose
 * data stays where it was (`legacyDir`).
 */
export function normalizeConfig (cfg, legacyDir) {
  const ok = (e) => e && KEY_RE.test(e.key || '') && typeof e.dir === 'string' && e.dir
  if (cfg && Array.isArray(cfg.shelves)) {
    const seen = new Set()
    const shelves = cfg.shelves.filter((e) => ok(e) && !seen.has(e.key) && seen.add(e.key))
      .map((e) => ({ key: e.key, dir: e.dir, label: typeof e.label === 'string' ? e.label : '', addedAt: e.addedAt || null, mirror: e.mirror === true }))
    const removed = (Array.isArray(cfg.removed) ? cfg.removed : []).filter((e) => ok(e) && !seen.has(e.key) && seen.add(e.key))
      .map((e) => ({ key: e.key, dir: e.dir }))
    return { version: 2, shelves, removed }
  }
  if (cfg && KEY_RE.test(cfg.baseKey || '')) return { version: 2, shelves: [{ key: cfg.baseKey, dir: legacyDir, label: '', addedAt: null }], removed: [] }
  return { version: 2, shelves: [], removed: [] }
}

/**
 * @param {object} o
 * @param {() => Promise<object|null>} o.readConfig
 * @param {(cfg: object) => Promise<void>} o.writeConfig
 * @param {((o: { bootstrap: string|null, name: string|null, dir: string }) => Promise<object>)|null} o.openShelf
 *        resolves to a ready app; null means shelves can't be added (one fixed shelf)
 * @param {() => string} [o.newDir]          where a newly created shelf keeps its data
 * @param {(key: string) => string} [o.joinDir]  where a joined shelf keeps its data
 * @param {string} [o.legacyDir]             where a single-shelf config kept its data
 * @param {Array<{ entry: object, app: object }>} [o.initial]  shelves already open
 * @param {string|null} [o.joinRefusal]      if set, joining is refused with this message (the demo)
 * @param {(msg: string) => void} [o.log]
 */
export function createShelfHost ({
  readConfig, writeConfig, openShelf,
  newDir = () => 'shelves/own-' + Date.now().toString(36),
  joinDir = (key) => 'shelves/' + idOf(key),
  legacyDir = 'corestore',
  initial = [],
  joinRefusal = null,
  log = () => {}
}) {
  const shelves = new Map() // id -> { entry, app, api, error, opening }
  const listeners = new Set()
  let config = { version: 2, shelves: [], removed: [] }
  let saving = Promise.resolve()
  let closed = false

  const emit = (name, id) => { for (const fn of listeners) { try { fn(name, id) } catch {} } }
  const save = () => {
    config.shelves = [...shelves.values()].map((s) => s.entry)
    saving = saving.then(() => writeConfig(config)).catch((err) => log('could not save the journal list: ' + err.message))
    return saving
  }

  // Start tracking a shelf; `opener` resolves to its ready app.
  function track (entry, opener) {
    const id = idOf(entry.key)
    const s = { entry, app: null, api: createApi(), error: null, opening: null }
    s.api.onEvent((name) => emit(name, id))
    s.opening = Promise.resolve().then(opener)
      .then((app) => {
        if (closed) return app.close()
        s.app = app
        s.api.attach(app)
      })
      .catch((err) => { s.error = err.message || String(err); log(`could not open journal ${id}: ${s.error}`) })
      .finally(() => { s.opening = null; emit('shelves') })
    shelves.set(id, s)
    return s
  }

  const started = (async () => {
    const saved = normalizeConfig(await readConfig().catch(() => null), legacyDir)
    let changed = false
    for (const { entry, app } of initial) {
      track({ label: '', addedAt: null, ...entry, key: app.key }, () => app)
    }
    for (const entry of saved.shelves) {
      if (shelves.has(idOf(entry.key))) {
        // Keep the saved label for a shelf that was passed in already open.
        const s = shelves.get(idOf(entry.key))
        s.entry = { ...s.entry, label: entry.label, addedAt: entry.addedAt }
        continue
      }
      if (!openShelf) continue
      track(entry, () => openShelf({ bootstrap: entry.key, name: null, dir: entry.dir, mirror: !!entry.mirror }))
    }
    if (initial.some(({ app }) => !saved.shelves.some((e) => e.key === app.key))) changed = true
    config = saved
    if (changed) await save()
  })()

  async function describe (id, s) {
    const base = { id, key: s.entry.key, label: s.entry.label || '', mirror: !!s.entry.mirror }
    if (s.error) return { ...base, status: 'error', error: s.error }
    if (!s.app) return { ...base, status: 'opening' }
    const info = await s.app.info()
    const editor = info.synced ? (await s.app.members()).find((m) => m.role === 'admin') : null
    const journal = info.synced && typeof s.app.journal === 'function' ? await s.app.journal() : null
    // Templates for authors, listed under each journal (Your journals).
    const templates = info.synced && typeof s.app.templates === 'function'
      ? (await s.app.templates()).map((t) => ({ id: t.id, name: t.name, format: t.format, note: t.note || '', file: t.file.split('/').pop(), size: t.size }))
      : []
    const role = info.isAdmin ? 'editor' : info.role === 'member' ? 'reviewer' : info.role === 'removed' ? 'removed' : 'reader'
    return { ...base, status: info.synced === false ? 'syncing' : 'ready', role, editor: editor ? editor.name : null, title: journal ? journal.title : '', templates, peers: info.peers ?? null }
  }

  async function list () {
    await started
    return Promise.all([...shelves.entries()].map(([id, s]) => describe(id, s).catch((err) => ({ id, key: s.entry.key, label: s.entry.label, status: 'error', error: err.message }))))
  }

  async function add (params) {
    if (!openShelf) throw new ApiError(400, 'This copy shows a single journal.')
    const mode = params && params.mode
    if (mode === 'create') {
      const name = typeof params.name === 'string' ? params.name.trim().slice(0, 64) : ''
      if (!name) throw new ApiError(400, 'Enter your name. Reviewers will see it next to your comments.')
      const dir = newDir()
      const app = await openShelf({ bootstrap: null, name, dir })
      track({ key: app.key, dir, label: cleanLabel(params.label), addedAt: Date.now() }, () => app)
      await shelves.get(idOf(app.key)).opening
      await save()
      log('journal created: ' + app.key)
      return { id: idOf(app.key) }
    }
    if (mode === 'join') {
      if (joinRefusal) throw new ApiError(400, joinRefusal)
      const key = String(params.key || '').trim().toLowerCase()
      if (!KEY_RE.test(key)) throw new ApiError(400, 'That journal key should be 64 letters and numbers (0–9, a–f).')
      if (shelves.has(idOf(key))) throw new ApiError(409, 'That journal is already in your list.', { id: idOf(key) })
      // A shelf you had before comes back with its data (and, if you edited it, your editor key).
      const before = config.removed.find((e) => e.key === key)
      config.removed = config.removed.filter((e) => e.key !== key)
      const dir = before ? before.dir : joinDir(key)
      // Opening continues in the background; the shelf shows as "opening" meanwhile.
      track({ key, dir, label: cleanLabel(params.label), addedAt: Date.now() }, () => openShelf({ bootstrap: key, name: null, dir }))
      await save()
      log('journal joined: ' + key)
      return { id: idOf(key) }
    }
    throw new ApiError(400, 'Choose whether to start a new journal or join one.')
  }

  async function rename ({ id, label } = {}) {
    const s = shelves.get(id)
    if (!s) throw new ApiError(404, 'That journal isn’t in your list.')
    s.entry = { ...s.entry, label: cleanLabel(label) }
    await save()
    return { id, label: s.entry.label }
  }

  // Keep a full copy of every article on this shelf (and share it), or only
  // previews plus what you open. Saved with the list, so it survives restarts.
  async function setMirror ({ id, on } = {}) {
    const s = shelves.get(id)
    if (!s) throw new ApiError(404, 'That journal isn’t in your list.')
    s.entry = { ...s.entry, mirror: on === true }
    await save()
    if (s.app && typeof s.app.setMirror === 'function') await s.app.setMirror(on === true)
    emit('shelves')
    return { id, mirror: s.entry.mirror }
  }

  async function remove ({ id } = {}) {
    if (!openShelf) throw new ApiError(400, 'This copy shows a single journal.')
    const s = shelves.get(id)
    if (!s) throw new ApiError(404, 'That journal isn’t in your list.')
    shelves.delete(id)
    config.removed = [...config.removed.filter((e) => e.key !== s.entry.key), { key: s.entry.key, dir: s.entry.dir }]
    await save()
    try { await s.opening } catch {}
    s.api.detach()
    if (s.app) await s.app.close().catch((err) => log('error closing journal: ' + err.message))
    log('journal removed from the list: ' + s.entry.key)
    return { removed: true }
  }

  async function route (req) {
    const { method, path } = req
    if (path === '/api/shelves') {
      if (method === 'GET') return json(200, { shelves: await list(), canAdd: !!openShelf, canJoin: !!openShelf && !joinRefusal })
      if (method === 'POST') { await started; return json(200, await add(readJson(req))) }
    }
    if (method === 'POST' && path === '/api/shelves/rename') { await started; return json(200, await rename(readJson(req))) }
    if (method === 'POST' && path === '/api/shelves/remove') { await started; return json(200, await remove(readJson(req))) }
    if (method === 'POST' && path === '/api/shelves/mirror') { await started; return json(200, await setMirror(readJson(req))) }

    const m = /^\/api\/s\/([^/]+)(\/.*)$/.exec(path)
    if (m) {
      await started
      const s = ID_RE.test(m[1]) && shelves.get(m[1])
      if (!s) throw new ApiError(404, 'That journal isn’t in your list.')
      if (s.opening) await s.opening
      if (s.error) throw new ApiError(503, `This journal could not be opened: ${s.error}`)
      return s.api.handle({ ...req, path: '/api' + m[2] })
    }
    throw new ApiError(404, 'Not found')
  }

  return {
    isShelfHost: true,
    started,
    async handle (req) {
      try {
        return await route(req)
      } catch (err) {
        return json(err.status || 500, { error: err.message, ...(err.id ? { id: err.id } : {}) })
      }
    },
    onEvent (fn) { listeners.add(fn); return () => listeners.delete(fn) },
    // The same operations as the routes, for entry points (web.js --join).
    list,
    add: async (params) => { await started; return add(params) },
    /** The open app for a shelf id, or null. */
    app (id) { const s = shelves.get(id); return s ? s.app : null },
    ids () { return [...shelves.keys()] },
    async close () {
      closed = true
      await started.catch(() => {})
      for (const s of shelves.values()) {
        try { await s.opening } catch {}
        s.api.detach()
        if (s.app) await s.app.close().catch((err) => log('error closing journal: ' + err.message))
      }
      await saving
    }
  }
}

/** A host around one already-open app: no list to change (tests, embedding). */
export function singleShelfHost (app) {
  return createShelfHost({
    readConfig: async () => null,
    writeConfig: async () => {},
    openShelf: null,
    initial: [{ entry: { dir: '' }, app }]
  })
}

function cleanLabel (label) {
  return typeof label === 'string' ? label.replace(/\s+/g, ' ').trim().slice(0, LABEL_MAX) : ''
}

function json (status, body) {
  return { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, json: body }
}

function readJson (req) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) throw new ApiError(415, 'Expected JSON.')
  if (req.body && req.body.byteLength > JSON_LIMIT) throw new ApiError(413, 'Request too large.')
  try { return JSON.parse(req.text() || '{}') } catch { throw new ApiError(400, 'That request is not valid JSON.') }
}
