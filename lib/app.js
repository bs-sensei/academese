// Wiring: one Corestore holding
//   - the Autobase for the shelf's log (multi-writer, gated by lib/protocol.js)
//   - this writer's own Hyperdrive, if they are an editor (single-writer)
//   - read-only copies of the other editors' drives
// replicated over Hyperswarm.
//
// Each published article lives in the drive of the editor who proposed it,
// pinned to the drive version and SHA-256 the editors signed off on. Readers
// fetch exactly that version and refuse bytes that don't match.
//
// Runs under Node (web.js, cli.js, seed.js) and Bare (the desktop app's worker),
// so it imports no runtime built-ins: only Holepunch modules that support both.
import Corestore from 'corestore'
import Autobase from 'autobase'
import Hyperbee from 'hyperbee'
import Hyperdrive from 'hyperdrive'
import Hyperswarm from 'hyperswarm'
import b4a from 'b4a'
import sodium from 'sodium-universal'
import { randomBytes } from 'hypercore-crypto'
import { makeApply, toHex, VERSION, previewPathFor, signaturePathFor, keyPathFor, templatePathFor, templateFileName } from './protocol.js'
import * as q from './queries.js'
import { sharedMethods } from './app-ops.js'

const DRIVE_NS = 'manuals-drive'
const HOUR = 3600000
const CHECKIN_EVERY = 12 * HOUR // the administrator's copy says "still here"
const WITNESS_EVERY = 23 * HOUR // a seeder vouches for the time about daily

export class ReviewApp {
  /**
   * @param {string} storage  directory for the Corestore
   * @param {object} opts
   * @param {string|null} opts.bootstrap  hex key of an existing base (null = create one, you become its administrator)
   * @param {string} [opts.name]          display name used when creating a base
   * @param {boolean} [opts.swarm=true]   set false in tests and replicate manually
   * @param {boolean} [opts.mirror=false] keep a full copy of every article (and seed it),
   *                                      instead of previews plus what you open or approved
   * @param {boolean} [opts.seeder=false] run as a seeder: mirror everything, and vouch for
   *                                      the time once the administrator adds this key as a seeder
   * @param {(msg: string) => void} [opts.log]  progress of slow operations (publishing)
   */
  constructor (storage, { bootstrap = null, name = null, swarm = true, mirror = false, seeder = false, log = () => {} } = {}) {
    this.log = log
    this.mirror = mirror || seeder
    this.seeder = seeder
    this.storage = storage
    this.bootstrap = bootstrap ? b4a.from(bootstrap, 'hex') : null
    this.name = name
    this.useSwarm = swarm
    this.store = null
    this.base = null
    this.own = null // my writable drive (editors)
    this.drives = new Map() // hex -> Hyperdrive (others', read-only)
    this.swarm = null
    this._syncing = null
    this._again = false
    this._cleared = new Set()
    this._fetched = new Set()
    this._verified = new Set()
    this._lastCheckin = 0
    this._lastWitness = 0
    this._timer = null
  }

  get view () { return this.base.view }
  get key () { return toHex(this.base.key) }
  get writerKey () { return toHex(this.base.local.key) }
  get writable () { return this.base.writable }
  // Kept for callers from before editors had drives.
  get drive () { return this.own }

  async ready () {
    this.store = new Corestore(this.storage)
    this.base = new Autobase(this.store, this.bootstrap, {
      valueEncoding: 'json',
      ackInterval: 1000,
      open: (viewStore) => new Hyperbee(viewStore.get({ name: 'reviews-view' }), {
        keyEncoding: 'utf-8',
        valueEncoding: 'json',
        extension: false
      }),
      apply: makeApply({ hexToKey: (hex) => b4a.from(hex, 'hex') }),
      close: (view) => view.close()
    })
    await this.base.ready()

    if (this.useSwarm) {
      this.swarm = new Hyperswarm()
      this.swarm.on('connection', (conn) => this.store.replicate(conn))
      this.swarm.join(this.base.discoveryKey)
    }

    if (!this.bootstrap) await this._initIfNew()
    await this._sync()
    this.base.on('update', () => { this._sync().catch(() => {}) })
    // Check-ins and witnesses are time-based, so look again now and then.
    this._timer = setInterval(() => { this._sync().catch(() => {}) }, HOUR)
    if (this._timer.unref) this._timer.unref()
    return this
  }

  async role () {
    const m = await q.getMember(this.view, this.writerKey)
    if (!m) return this.writable ? 'writer (pending sync)' : 'reader'
    return m.active ? m.role : 'removed'
  }

  sha256 (data) {
    const out = b4a.alloc(32)
    sodium.crypto_hash_sha256(out, data)
    return b4a.toString(out, 'hex')
  }

  // ---- lifecycle helpers ----------------------------------------------------

  async _initIfNew () {
    await this.base.update()
    if (await q.getAdmin(this.view)) return
    const drive = await this._ownDrive()
    await this.append({ type: 'init', name: this.name || 'admin', drive: toHex(drive.key) })
  }

  // My own writable drive: always the same one, derived from this Corestore.
  // (For the shelf's creator it is also the shelf's original drive.)
  async _ownDrive () {
    if (this.own) return this.own
    const drive = new Hyperdrive(this.store.namespace(DRIVE_NS))
    await drive.ready()
    this.own = drive
    if (this.swarm) this.swarm.join(drive.discoveryKey)
    return drive
  }

  async _driveByKey (hex) {
    if (this.own && toHex(this.own.key) === hex) return this.own
    let drive = this.drives.get(hex)
    if (drive) return drive
    drive = new Hyperdrive(this.store.namespace(DRIVE_NS), b4a.from(hex, 'hex'))
    this.drives.set(hex, drive)
    await drive.ready()
    if (this.swarm) this.swarm.join(drive.discoveryKey)
    return drive
  }

  // After every update: keep drives open, fetch and delete what the log says,
  // and do this copy's periodic duties. Runs one at a time.
  _sync () {
    if (this._syncing) { this._again = true; return this._syncing }
    this._syncing = (async () => {
      do {
        this._again = false
        await this.__sync().catch(() => {})
      } while (this._again)
    })().finally(() => { this._syncing = null })
    return this._syncing
  }

  async __sync () {
    const me = await q.getMember(this.view, this.writerKey)
    const isEditor = !!(me && me.active && (me.role === 'admin' || me.role === 'editor'))

    // Editors register their own drive the first time.
    if (isEditor && this.writable && !(await q.getDriveOf(this.view, this.writerKey))) {
      const own = await this._ownDrive()
      const ownHex = toHex(own.key)
      const owner = await q.getDriveOwner(this.view, ownHex)
      if (!owner) await this.append({ type: 'register-drive', drive: ownHex })
    }

    // My own drive first, if I have one, so it's never opened a second time
    // as if it were someone else's (two handles on one writable drive).
    if (!this.own && me && me.active) {
      const mine = (await q.getDriveOf(this.view, this.writerKey)) || (me.role === 'admin' ? await q.getDriveKey(this.view) : null)
      if (mine) {
        const own = await this._ownDrive()
        if (toHex(own.key) !== mine) this.log(`this copy’s drive ${toHex(own.key).slice(0, 8)}… isn’t the one registered for it (${mine.slice(0, 8)}…)`)
      }
    }

    // Open every editor's drive. Previews are small, so fetch them all for
    // browsing; whole articles download when opened (or all of them, mirroring).
    const myDrive = this.own ? toHex(this.own.key) : null
    for (const { drive: hex } of await q.listDrives(this.view)) {
      if (hex === myDrive) continue
      const fresh = !this.drives.has(hex)
      const drive = await this._driveByKey(hex)
      if (fresh) drive.download(this.mirror ? '/' : '/previews').done().catch(() => {})
    }

    for (const f of await q.listFiles(this.view, { includeUnpublished: true })) {
      if (!f.drive || f.drive === myDrive) continue
      const id = `${f.drive}|${f.version ?? ''}|${f.path}`
      if (f.state === 'suspended' || f.state === 'revoked') {
        // A takedown deletes this copy's data for it. The publishing editor
        // keeps theirs, so the article can be restored.
        if (!this._cleared.has(id)) {
          this._cleared.add(id)
          this._fetched.delete(id)
          await this._withVersion(f, (src) => src.clear(f.path)).catch(() => {})
        }
        continue
      }
      this._cleared.delete(id)
      // Editors who signed off keep hosting what they approved; mirrors keep everything.
      const keep = this.mirror || (Array.isArray(f.approvals) && f.approvals.includes(this.writerKey))
      if (keep && !this._fetched.has(id)) {
        this._fetched.add(id)
        this._withVersion(f, (src) => src.download(f.path).done()).catch(() => this._fetched.delete(id))
      }
    }

    // The administrator's copy checks in, for the dead man's switch.
    if (me && me.active && me.role === 'admin' && this.writable && Date.now() - this._lastCheckin > CHECKIN_EVERY) {
      const last = await q.getCheckin(this.view)
      if (!last || Date.now() - last.ts > CHECKIN_EVERY) await this.checkin()
      this._lastCheckin = Date.now()
    }

    // A seeder vouches for the time.
    if (this.seeder && me && me.active && me.role === 'seeder' && this.writable && Date.now() - this._lastWitness > WITNESS_EVERY) {
      await this.append({ type: 'witness', ts: Date.now() })
      this._lastWitness = Date.now()
    }
  }

  // Run fn on the drive snapshot an entry is pinned to (or the live drive).
  async _withVersion (f, fn) {
    const drive = await this._driveByKey(f.drive || await q.getDriveKey(this.view))
    if (!Number.isInteger(f.version)) return fn(drive)
    const snap = drive.checkout(f.version)
    try { return await fn(snap) } finally { await snap.close() }
  }

  /** Keep (or stop keeping) a full copy of every article on this computer. */
  async setMirror (on) {
    this.mirror = !!on || this.seeder
    if (this.mirror) for (const d of this.drives.values()) d.download('/').done().catch(() => {})
    this._fetched.clear()
    await this._sync()
  }

  async close () {
    if (this._timer) clearInterval(this._timer)
    if (this._syncing) await this._syncing.catch(() => {})
    if (this.swarm) await this.swarm.destroy()
    for (const d of this.drives.values()) await d.close().catch(() => {})
    if (this.own) await this.own.close()
    if (this.base) await this.base.close()
    if (this.store) await this.store.close()
  }

  // ---- writes ---------------------------------------------------------------

  async append (op) {
    if (!this.base.writable) {
      throw new Error('Not a writer yet. Send your writer key to the administrator: ' + this.writerKey)
    }
    await this.base.append({ v: VERSION, ...op })
  }

  // Editors publish from their own drive, registered on first use.
  async _ensureDrive () {
    if (!(await this.isEditor())) throw new Error('Only editors can do that.')
    const own = await this._ownDrive()
    const hex = toHex(own.key)
    const registered = await q.getDriveOf(this.view, this.writerKey)
    if (registered && registered !== hex) throw new Error('This copy’s drive doesn’t match the one registered for you.')
    if (!registered) {
      const legacy = (await this.isAdmin()) && await q.getDriveKey(this.view)
      if (legacy !== hex) {
        this.log('publish: registering this editor’s drive')
        await this.append({ type: 'register-drive', drive: hex })
        await this.base.update()
      }
    }
    return own
  }

  /**
   * Propose an article: its bytes go into your drive, pinned by version and
   * SHA-256. It goes live once another editor signs off (or at once, while
   * you are the only editor).
   * @param {object} opts  title, bibtex, preview (image bytes of page 1), previewExt, pages, path
   * @returns {Promise<string>} the article's path
   */
  async publishData (filename, data, { title = '', bibtex, preview = null, previewExt = 'webp', pages = null, path = null } = {}) {
    const t0 = Date.now()
    const step = (what) => this.log(`publish: ${what} (${Date.now() - t0} ms)`)
    step(`starting, ${data.byteLength} bytes`)
    const own = await this._ensureDrive()
    step('drive ready')
    path = path || await this.freePath(filename)
    await own.put(path, data) // bytes first...
    step(`stored ${path}`)
    let previewPath
    if (preview) {
      previewPath = previewPathFor(path, previewExt)
      await own.put(previewPath, preview)
      step('stored the preview')
    }
    const hash = this.sha256(data)
    step('fingerprint taken')
    // ...then propose exactly this version of them
    await this.append({
      type: 'publish-file',
      path,
      title,
      ...(bibtex ? { bibtex } : {}),
      size: data.byteLength,
      drive: toHex(own.key),
      version: own.version,
      hash,
      ...(previewPath ? { preview: previewPath } : {}),
      ...(pages ? { pages } : {})
    })
    step('recorded in the journal’s log')
    return path
  }

  /**
   * Store a detached signature and its signer's public key in your drive,
   * labelled author, editor or reviewer. The caller (an editor's page) has
   * already checked it; every viewer checks it again for themselves.
   */
  async addSignature (path, s, role = 'author') {
    const own = await this._ensureDrive()
    const fpr = String(s.fingerprint).toUpperCase()
    const signature = signaturePathFor(path, fpr)
    const key = keyPathFor(fpr)
    await own.put(signature, b4a.from(s.signature))
    await own.put(key, b4a.from(s.key))
    await this.append({ type: 'add-signature', path, fingerprint: fpr, signature, key, signer: s.signer, email: s.email || null, source: s.source, created: s.created ?? null, role, drive: toHex(own.key) })
  }

  /**
   * Offer an author template (or replace one, by id): the file goes into your
   * drive, pinned by version and SHA-256 like an article.
   * @returns {Promise<string>} the template's id
   */
  async addTemplate ({ id = null, name, format, note, filename, data }) {
    const own = await this._ensureDrive()
    id = id || b4a.toString(randomBytes(6), 'hex')
    const file = templatePathFor(id, templateFileName(filename))
    await own.put(file, data)
    await this.append({ type: 'set-template', id, name, format, ...(note !== undefined ? { note } : {}), file, drive: toHex(own.key), version: own.version, hash: this.sha256(data), size: data.byteLength })
    return id
  }

  /** A template's bytes, fetched from its editor's drive and checked against its fingerprint. */
  async readTemplate (id, { timeout = 15000 } = {}) {
    const t = await q.getTemplate(this.view, id)
    if (!t) throw new Error('That template is no longer offered.')
    const data = await this._withVersion({ drive: t.drive, version: t.version }, (src) => src.get(t.file, { timeout }))
    if (!data) throw new Error('This template hasn’t reached this computer yet. It downloads from another copy when one is online.')
    if (this.sha256(data) !== t.hash) throw new Error('This template doesn’t match the file the editor uploaded.')
    return data
  }

  async removeSignature (path, fingerprint) {
    await this.append({ type: 'remove-signature', path, fingerprint: String(fingerprint).toUpperCase() })
  }

  // Replace a signer's stored key with a newer copy (new identity claims, a revocation...).
  async updateKey (fingerprint, armored) {
    const own = await this._ensureDrive()
    await own.put(keyPathFor(String(fingerprint).toUpperCase()), b4a.from(armored))
  }

  async setPreview (path, image, ext = 'webp', pages = null) {
    const own = await this._ensureDrive()
    const previewPath = previewPathFor(path, ext)
    await own.put(previewPath, image)
    await this.append({ type: 'update-file', path, preview: previewPath, previewDrive: toHex(own.key), ...(pages ? { pages } : {}) })
    return previewPath
  }

  async comment (path, text) {
    const id = b4a.toString(randomBytes(6), 'hex')
    await this.append({ type: 'comment', path, id, text, ts: Date.now() })
    return id
  }

  // ---- reads ----------------------------------------------------------------

  /**
   * An article's approved bytes (`pending`: a proposal's, for editors
   * reviewing it), checked against the SHA-256 the editors signed off on;
   * or a supporting file (preview, signature, key) from a registered drive.
   */
  async readFile (path, { drive = null, pending = false, timeout = 15000 } = {}) {
    const entry = pending ? await q.getPending(this.view, path) : await q.getFile(this.view, path)
    if (pending && !entry) throw new Error('That proposal is no longer waiting.')
    if (entry && (!drive || drive === entry.drive)) {
      const data = await this._withVersion(entry, (src) => src.get(path, { timeout }))
      if (!data) throw new Error('This file hasn’t reached this computer yet. It downloads from another copy when one is online.')
      if (entry.hash) {
        const id = `${entry.drive}|${entry.version}|${path}|${entry.hash}`
        if (!this._verified.has(id)) {
          if (this.sha256(data) !== entry.hash) throw new Error('This file doesn’t match the version the editors approved.')
          this._verified.add(id)
        }
      }
      return data
    }
    const hex = drive || await q.getDriveKey(this.view)
    if (!hex || !(await q.listDrives(this.view)).some((d) => d.drive === hex)) throw new Error('That drive isn’t on this shelf.')
    const d = await this._driveByKey(hex)
    const data = await d.get(path, { timeout })
    if (!data) throw new Error('No such file in the drive: ' + path)
    return data
  }

  // ---- hooks for UIs --------------------------------------------------------

  sync () { return this.base.update() }

  onUpdate (fn) {
    this.base.on('update', fn)
    return () => this.base.off('update', fn)
  }

  async info () {
    const me = await q.getMember(this.view, this.writerKey)
    const admin = await q.getAdmin(this.view)
    return {
      // false until we've received the shelf's history from a peer (joiners)
      synced: admin !== null,
      key: this.key,
      writerKey: this.writerKey,
      name: me ? me.name : null,
      role: await this.role(),
      isAdmin: admin === this.writerKey,
      isEditor: await this.isEditor(),
      writable: this.writable,
      driveReady: (await q.listDrives(this.view)).length > 0,
      myDrive: await this.myDrive(),
      mirror: this.mirror,
      seeder: this.seeder,
      peers: this.swarm ? this.swarm.connections.size : null
    }
  }
}

Object.assign(ReviewApp.prototype, sharedMethods)
