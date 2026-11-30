// An in-memory stand-in for ReviewApp, for trying the web UI without any P2P
// dependencies or other peers. It runs the REAL gate (lib/protocol.js) and
// queries; only storage, replication and the Hyperdrive are faked.
//
//   node web.js --demo                 # you are the shelf owner
//   node web.js --demo --as priya      # a member
//   node web.js --demo --as guest      # someone who hasn't been added yet
//   node web.js --demo --size 1000     # how many manuals to generate on first run (default 300)
//   node web.js --demo --fresh         # throw away the saved demo and start over
//
// With a `dir` (web.js uses ./data/demo), everything is saved: identities in
// identities.json, every change as one line in log.jsonl, and file bytes in
// blobs/. On start the log is replayed through the gate, exactly how Autobase
// rebuilds a view. Several processes (--as owner, --as priya, ...) can share
// one dir: each appends its own lines and tails the file for the others', so
// they behave like peers that are always in sync. Without a `dir` (tests),
// everything stays in memory.
import { EventEmitter } from 'node:events'
import { randomBytes, createHash } from 'node:crypto'
import fs from 'node:fs/promises'
import nodePath from 'node:path'
import { makeApply, VERSION, previewPathFor, signaturePathFor, keyPathFor, templatePathFor, templateFileName } from './protocol.js'
import * as q from './queries.js'
import { formatEntry } from './bibtex.js'
import { sharedMethods } from './app-ops.js'

const sha256 = (data) => createHash('sha256').update(data).digest('hex')

class MemView {
  constructor () { this.m = new Map(); this.sorted = null }
  async get (k) { return this.m.has(k) ? { key: k, value: structuredClone(this.m.get(k)) } : null }
  async put (k, v) { if (!this.m.has(k)) this.sorted = null; this.m.set(k, structuredClone(v)) }
  async del (k) { this.m.delete(k); this.sorted = null }
  async * createReadStream ({ gt, lt }) {
    if (!this.sorted) this.sorted = [...this.m.keys()].sort()
    for (const k of this.sorted) {
      if (k > gt && k < lt && this.m.has(k)) yield { key: k, value: structuredClone(this.m.get(k)) }
    }
  }
}

const hexKey = () => randomBytes(32).toString('hex')
const fromHex = (h) => Buffer.from(h, 'hex')

export class DemoApp {
  /**
   * variant: 'main' (the full demo), 'workshop' (a second, smaller shelf edited
   * by Rosa, for trying several shelves), or 'empty' (a new shelf: just you,
   * as its editor, named ownerName).
   */
  constructor ({ as = 'owner', size = 300, dir = null, fresh = false, variant = 'main', ownerName = null } = {}) {
    this.as = as
    this.variant = variant
    this.ownerName = ownerName || (variant === 'workshop' ? 'Rosa' : 'Sam')
    this.size = Math.max(0, Number(size) || 0)
    this.dir = dir
    this.fresh = fresh
    this.view = new MemView()
    this.blobs = new Map() // in-memory mode only: the fake Hyperdrive, path -> bytes
    this.covers = new Map() // in-memory mode only: generated manuals, rendered on demand
    this.events = new EventEmitter()
    this._apply = makeApply({ hexToKey: fromHex })
    this._host = { addWriter: async () => {}, removeWriter: async () => {} }
    this._quiet = false
    this._offset = 0 // bytes of log.jsonl already applied
    this._q = Promise.resolve() // serializes log reads
    this._poll = null
  }

  get writerKey () { return this.people[this.as] }
  get persistent () { return !!this.dir }
  get _log () { return nodePath.join(this.dir, 'log.jsonl') }
  _blobFile (path) { return nodePath.join(this.dir, 'blobs', encodeURIComponent(path)) }

  async ready () {
    if (this.dir) {
      if (this.fresh) await fs.rm(this.dir, { recursive: true, force: true })
      await fs.mkdir(nodePath.join(this.dir, 'blobs'), { recursive: true })
    }
    const ids = this.dir && await fs.readFile(nodePath.join(this.dir, 'identities.json'), 'utf8').then(JSON.parse).catch(() => null)
    const seeded = ids && await fs.stat(this._log).then((st) => st.size > 0).catch(() => false)
    const saveIds = () => this.dir && fs.writeFile(nodePath.join(this.dir, 'identities.json'),
      JSON.stringify({ people: this.people, key: this.key, driveKey: this.driveKey, drives: this.drives }, null, 2))
    if (ids && seeded) {
      Object.assign(this, ids)
      // Demo folders from before editors had drives: give everyone one.
      if (!this.drives) {
        this.drives = Object.fromEntries(Object.keys(this.people).map((who) => [who, who === 'owner' ? this.driveKey : hexKey()]))
        await saveIds()
      }
    } else {
      this.people = { owner: hexKey(), priya: hexKey(), marcus: hexKey(), guest: hexKey() }
      this.key = hexKey()
      this.driveKey = hexKey()
      this.drives = { owner: this.driveKey, priya: hexKey(), marcus: hexKey(), guest: hexKey() }
      await this._seed()
      await saveIds()
    }
    if (!this.people[this.as]) throw new Error('--as must be one of: ' + Object.keys(this.people).join(', '))

    if (this.dir) {
      this._quiet = true
      await this._catchUp()
      this._quiet = false
      // Pick up changes written by other demo processes sharing this dir.
      this._poll = setInterval(() => { this._catchUp().catch(() => {}) }, 400)
      this._poll.unref()
    }
    return this
  }

  // Builds the starting shelf as a list of ops, then either writes it to the
  // log (saved mode) or applies it directly (in-memory mode).
  async _seed () {
    const P = this.people
    const ops = []
    const run = (who, op) => ops.push({ from: P[who], op: { v: VERSION, ...op } })
    const covers = new Map()
    const rnd = mulberry32(this.variant === 'workshop' ? 99 : 1234)
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)]

    run('owner', { type: 'init', name: this.ownerName, drive: this.driveKey })
    if (this.variant === 'empty') return this._writeSeed(ops, covers, new Map())
    if (this.variant === 'main') {
      run('owner', {
        type: 'set-journal',
        title: 'Journal of Practical Repair',
        description: 'Peer-reviewed manuals and repair procedures for household equipment, written and checked by the people who fix it.',
        publisher: 'The editors',
        license: 'CC-BY-4.0',
        peerReview: 'Each manual is read by at least one reviewer chosen by the editors, and goes live only once two editors have signed off on the same file.'
      })
    }
    run('owner', { type: 'add-writer', key: P.priya, name: 'Priya' })
    run('owner', { type: 'add-writer', key: P.marcus, name: 'Marcus' })

    // A few hand-written manuals with real discussion, always present.
    const now = Date.now()
    const day = 86400000
    // [file, title, kind, shape, hue, BibTeX fields]. The bike hub manual has no
    // entry: it stands for a manual published before the shelf used BibTeX.
    const fixed = this.variant === 'workshop' ? [] : [
      ['dishwasher-dw450.pdf', 'Dishwasher DW-450', "Owner's manual", 'box', 210,
        { key: 'patel2026dishwasher', author: 'Patel, Priya and Berg, Olaf and Whitfield, Dana', organization: 'Kestrel Home Appliances', edition: 'Second', year: '2026', month: 'March',
          abstract: 'Installation, daily use and maintenance of the DW-450 dishwasher, with a revised filter diagram and a troubleshooting table for the error codes owners report most often.' }],
      ['espresso-machine.pdf', 'Espresso machine, single boiler', 'Service manual', 'tall', 20,
        { key: 'hale2025espresso', author: 'Hale, Marcus', organization: 'Fenwick Coffee Machines', year: '2025', month: 'November',
          abstract: 'A service procedure for single-boiler espresso machines: descaling ratios, gasket replacement and pressure calibration, tested on three revisions of the machine.' }],
      ['table-saw-10in.pdf', '10-inch table saw', "Owner's manual", 'wide', 0,
        { key: 'northfield2024saw', author: '{Northfield Tool Company}', organization: 'Northfield Tool Company', year: '2024', month: 'July', url: 'https://northfield.example/manuals/ts10' }],
      ['furnace-filter.pdf', 'Furnace filter replacement', 'Quick start', 'tall', 140,
        { key: 'brightair2023filter', author: '{Brightair Heating}', organization: 'Brightair Heating', year: '2023', month: 'January' }],
      ['bike-hub-service.pdf', 'Rear hub service, 8-speed', 'Service manual', 'tool', 280, null]
    ]
    for (const [file, title, kind, shape, hue, b] of fixed) {
      const path = '/manuals/' + file
      const cover = { title, kind, hue, shape, year: b ? Number(b.year) : 2020 }
      covers.set(path, cover)
      run('owner', { type: 'publish-file', path, title, ...(b ? { bibtex: demoEntry(title, b) } : {}), size: makePdf(cover).byteLength })
    }
    const c = (who, file, text, ago) =>
      run(who, { type: 'comment', path: '/manuals/' + file, id: randomBytes(6).toString('hex'), text, ts: now - ago })
    c('priya', 'dishwasher-dw450.pdf', 'The filter diagram on page 12 is mirrored. The arrow points the wrong way on the real unit.', 3 * day)
    c('marcus', 'dishwasher-dw450.pdf', 'Confirmed. Also the spray arm unscrews clockwise, not counter-clockwise.', 2 * day)
    c('owner', 'dishwasher-dw450.pdf', 'Thanks both. I will add a note to the next scan.', day)
    c('marcus', 'table-saw-10in.pdf', 'Blade height crank needs a 13 mm socket, which the manual never says.', 5 * day)
    c('priya', 'espresso-machine.pdf', 'Descaling section is solid. Use the 1:4 ratio, not the one on the box.', 6 * day)
    const r = (who, file, stars) => run(who, { type: 'rate', path: '/manuals/' + file, stars })
    r('priya', 'dishwasher-dw450.pdf', 3)
    r('marcus', 'dishwasher-dw450.pdf', 4)
    r('marcus', 'table-saw-10in.pdf', 5)
    r('priya', 'espresso-machine.pdf', 5)
    r('owner', 'espresso-machine.pdf', 4)

    // Real detached signatures (made with GnuPG, see test/fixtures/pgp) on the
    // demo's dishwasher and espresso manuals, whose bytes match the fixtures.
    const sigBlobs = new Map()
    const fixtures = new URL('../test/fixtures/pgp/', import.meta.url)
    const fx = (name) => fs.readFile(new URL(name, fixtures), 'utf8')
    if (fixed.length) try {
      const add = async (manual, sigFile, keyFile, fpr, signer, email, source, role = 'author') => {
        const path = '/manuals/' + manual
        const signature = signaturePathFor(path, fpr)
        const key = keyPathFor(fpr)
        sigBlobs.set(signature, await fx(sigFile))
        sigBlobs.set(key, await fx(keyFile))
        run('owner', { type: 'add-signature', path, fingerprint: fpr, signature, key, signer, email, source, created: null, role })
      }
      await add('dishwasher-dw450.pdf', 'priya.dishwasher.asc', 'priya.pub.asc', 'C0416C1B111B0DFC7A0195779AF5816ACEF6715F', 'Priya Patel', 'priya@example.org', { kind: 'vks', ref: 'https://keys.openpgp.org' })
      // Marcus peer-reviewed the dishwasher manual and signed it as its reviewer.
      await add('dishwasher-dw450.pdf', 'marcus.dishwasher.asc', 'marcus.pub.asc', '8DAD1C71EA53CFC658FBB04EDDED893ACCA90C13', 'Marcus Hale', 'marcus@example.net', { kind: 'wkd', ref: 'marcus@example.net' }, 'reviewer')
      await add('dishwasher-dw450.pdf', 'olaf.dishwasher.asc', 'olaf.pub.asc', '82C8C8EFB3D675D8BA2711A2A0FD3FF76E27D06F', 'Olaf Berg', 'olaf@example.com', { kind: 'hkp', ref: 'https://keyserver.ubuntu.com' })
      await add('dishwasher-dw450.pdf', 'dana.dishwasher.asc', 'dana.pub.asc', '2ED9A05F8E259CF01D91BA577CC8B0DC0F0D6314', 'Dana Whitfield', 'dana@example.com', { kind: 'file', ref: 'dana.pub.asc' })
      await add('espresso-machine.pdf', 'marcus.espresso.asc', 'marcus.pub.asc', '8DAD1C71EA53CFC658FBB04EDDED893ACCA90C13', 'Marcus Hale', 'marcus@example.net', { kind: 'wkd', ref: 'marcus@example.net' })
      // Priya's signature over the espresso manual, attached to the table saw:
      // shows what viewers see when a signature doesn't match the file.
      await add('table-saw-10in.pdf', 'priya.wrong-file.asc', 'priya.pub.asc', 'C0416C1B111B0DFC7A0195779AF5816ACEF6715F', 'Priya Patel', 'priya@example.org', { kind: 'vks', ref: 'https://keys.openpgp.org' })
      // Priya and Marcus put their public keys on their profiles.
      run('priya', { type: 'set-profile', key: await fx('priya.pub.asc'), fingerprint: 'C0416C1B111B0DFC7A0195779AF5816ACEF6715F', name: 'Priya Patel', email: 'priya@example.org' })
      run('marcus', { type: 'set-profile', key: await fx('marcus.pub.asc'), fingerprint: '8DAD1C71EA53CFC658FBB04EDDED893ACCA90C13', name: 'Marcus Hale', email: 'marcus@example.net' })
    } catch {
      // fixtures not present (e.g. a trimmed copy): the demo just has no signatures
    }

    const used = new Set(fixed.map((f) => f[0]))
    for (let i = 0; i < this.size; i++) {
      const thing = pick(THINGS)
      const kind = pick(KINDS)
      const model = `${thing.code}-${100 + Math.floor(rnd() * 900)}${rnd() < 0.3 ? pick(['X', 'S', 'Pro', 'II']) : ''}`
      const title = `${thing.name} ${model}, ${kind}`
      let file = slug(`${thing.name}-${model}-${kind}`) + '.pdf'
      if (used.has(file)) file = file.replace('.pdf', `-${i}.pdf`)
      used.add(file)
      const path = '/manuals/' + file
      const y = 2018 + Math.floor(rnd() * 9)
      const m = 1 + Math.floor(rnd() * (y === 2026 ? 11 : 12))
      const brand = pick(BRANDS)
      // Most manuals are by the maker; some name their technical writers.
      const writers = rnd() < 0.35 ? [pick(WRITERS), ...(rnd() < 0.3 ? [pick(WRITERS)] : [])] : []
      const b = {
        key: `${(writers[0] || brand).split(/\s+/).pop()}${y}${thing.code}`.normalize('NFKD').replace(/[^A-Za-z0-9]/g, '').toLowerCase(),
        author: writers.length ? [...new Set(writers)].join(' and ') : `{${brand}}`,
        organization: brand,
        ...(rnd() < 0.15 ? { edition: pick(['Second', 'Third', '2nd', 'Revised']) } : {}),
        ...(rnd() < 0.06 ? {} : { year: String(y), ...(rnd() < 0.7 ? { month: MONTH_NAMES[m - 1] } : {}) })
      }
      const cover = { title: `${thing.name} ${model}`, kind, hue: Math.floor(rnd() * 360), shape: thing.shape, year: y }
      covers.set(path, cover)
      run('owner', { type: 'publish-file', path, title, bibtex: demoEntry(title, b), size: makePdf(cover).byteLength })

      if (rnd() < 0.45) {
        const who = rnd() < 0.5 ? 'priya' : 'marcus'
        run(who, { type: 'rate', path, stars: 2 + Math.floor(rnd() * 4) })
        if (rnd() < 0.5) run(who === 'priya' ? 'marcus' : 'priya', { type: 'rate', path, stars: 1 + Math.floor(rnd() * 5) })
      }
      const nComments = rnd() < 0.3 ? 1 + Math.floor(rnd() * 3) : 0
      for (let k = 0; k < nComments; k++) {
        run(pick(['priya', 'marcus', 'owner']), {
          type: 'comment', path, id: randomBytes(6).toString('hex'), text: pick(COMMENTS), ts: Date.parse(`${y}-06-01`) + k * 86400000
        })
      }
    }

    if (this.variant === 'main') {
      // Marcus becomes an editor: from now on, publishing needs a second sign-off.
      run('owner', { type: 'add-editor', key: P.marcus })
      run('marcus', { type: 'register-drive', drive: this.drives.marcus })
      // His proposal is waiting for Sam's sign-off...
      const cover = { title: 'Heat pump HP-200', kind: 'Installation guide', hue: 190, shape: 'box', year: 2026 }
      const bytes = makePdf(cover)
      const hash = sha256(bytes)
      sigBlobs.set('sha256-' + hash, bytes)
      run('marcus', {
        type: 'publish-file',
        path: '/manuals/heat-pump-hp-200-install.pdf',
        title: 'Heat pump HP-200: installation guide',
        bibtex: demoEntry('Heat pump HP-200: installation guide', { key: 'bello2026heat', author: 'Bello, Aisha and Ortega, Tom{\\\'a}s', organization: 'Tidewater Pumps', year: '2026', month: 'October' }),
        size: bytes.byteLength,
        drive: this.drives.marcus,
        version: 1,
        hash
      })
      // ...and Sam has asked Priya to review it.
      run('owner', { type: 'review-request', reviewer: P.priya, title: 'Heat pump HP-200: installation guide', ts: now - 2 * day })
    }

    if (this.variant === 'main') {
      // Two templates for authors, offered by Sam.
      const tpl = (id, name, format, note, file, text) => {
        const bytes = Buffer.from(text)
        const hash = sha256(bytes)
        sigBlobs.set('sha256-' + hash, bytes)
        run('owner', { type: 'set-template', id, name, format, note, file: `/templates/${id}/${file}`, drive: this.driveKey, version: 1, hash, size: bytes.byteLength })
      }
      tpl('latex01', 'Article template', 'latex', 'Compile with pdflatex or lualatex. Put references in refs.bib.', 'repair-article.tex', DEMO_TEX)
      tpl('md01', 'Pandoc Markdown template', 'markdown', 'Convert with pandoc repair-article.md -o repair-article.pdf --citeproc.', 'repair-article.md', DEMO_MD)
    }

    // One refused op, so the "Refused" list has something in it.
    run('priya', { type: 'publish-file', path: '/manuals/my-upload.pdf' })
    return this._writeSeed(ops, covers, sigBlobs)
  }

  async _writeSeed (ops, covers, sigBlobs) {
    if (this.dir) {
      for (const [path, cover] of covers) await fs.writeFile(this._blobFile(path), makePdf(cover))
      for (const [path, text] of sigBlobs) await fs.writeFile(this._blobFile(path), text)
      // Write to a temp file and rename, so a crash mid-seed can't leave half a log.
      const tmp = this._log + '.tmp'
      await fs.writeFile(tmp, ops.map((o) => JSON.stringify(o)).join('\n') + '\n')
      await fs.rename(tmp, this._log)
    } else {
      this.covers = covers
      for (const [path, text] of sigBlobs) this.blobs.set(path, Buffer.from(text))
      this._quiet = true
      for (const { from, op } of ops) await this._applyOne(from, op)
      this._quiet = false
    }
  }

  async _applyOne (fromHexKey, value) {
    await this._apply([{ value, from: { key: fromHex(fromHexKey) } }], this.view, this._host)
  }

  // Apply any lines added to log.jsonl since we last looked, in file order.
  // File order is the single linear history every process agrees on.
  _catchUp () {
    if (!this.dir) return Promise.resolve()
    this._q = this._q.then(async () => {
      const fh = await fs.open(this._log, 'r')
      let applied = 0
      try {
        const { size } = await fh.stat()
        if (size <= this._offset) return
        const buf = Buffer.alloc(size - this._offset)
        await fh.read(buf, 0, buf.length, this._offset)
        const end = buf.lastIndexOf(0x0a) // only whole lines; a partial last line waits
        if (end === -1) return
        for (const line of buf.subarray(0, end).toString('utf8').split('\n')) {
          if (!line.trim()) continue
          let entry
          try { entry = JSON.parse(line) } catch { continue } // a damaged line is skipped, like a bad block
          if (typeof entry.from !== 'string' || !/^[0-9a-f]{64}$/.test(entry.from)) continue
          await this._applyOne(entry.from, entry.op)
          applied++
        }
        this._offset += end + 1
      } finally {
        await fh.close()
      }
      if (applied && !this._quiet) setImmediate(() => this.events.emit('update'))
    })
    return this._q
  }

  async _run (fromHexKey, op) {
    const value = { v: VERSION, ...op }
    if (this.dir) {
      // Append our line, then read the log up to the end so our change (and
      // anything another process wrote just before it) is applied in file order.
      await fs.appendFile(this._log, JSON.stringify({ from: fromHexKey, op: value }) + '\n')
      await this._catchUp()
    } else {
      await this._applyOne(fromHexKey, value)
      if (!this._quiet) setImmediate(() => this.events.emit('update'))
    }
  }

  get writable () { return this._writable }

  async _refreshWritable () {
    const m = await q.getMember(this.view, this.writerKey)
    this._writable = !!(m && m.active)
  }

  async append (op) {
    await this._refreshWritable()
    if (!this._writable) {
      throw new Error('Not a writer yet. Send your writer key to the administrator: ' + this.writerKey)
    }
    await this._run(this.writerKey, op)
  }

  async role () {
    const m = await q.getMember(this.view, this.writerKey)
    if (!m) return 'reader'
    return m.active ? m.role : 'removed'
  }

  async info () {
    await this._refreshWritable()
    const me = await q.getMember(this.view, this.writerKey)
    return {
      synced: true,
      peers: null,
      key: this.key,
      writerKey: this.writerKey,
      name: me ? me.name : null,
      role: await this.role(),
      isAdmin: await this.isAdmin(),
      isEditor: await this.isEditor(),
      writable: this._writable,
      driveReady: true,
      myDrive: await this.myDrive(),
      mirror: true,
      demo: { as: this.as, saved: this.persistent, dir: this.dir }
    }
  }

  sha256 (data) { return sha256(data) }
  async setMirror () {} // the demo keeps everything locally

  // Editors publish from their own drive; register it the first time.
  async _ensureDrive () {
    if (!(await this.isEditor())) throw new Error('Only editors can do that.')
    const mine = await this.myDrive()
    if (mine) return mine
    if (await this.isAdmin()) {
      const legacy = await q.getDriveKey(this.view)
      if (legacy) return legacy
    }
    await this.append({ type: 'register-drive', drive: this.drives[this.as] })
    return this.drives[this.as]
  }

  async publishData (filename, data, { title = '', bibtex, preview = null, previewExt = 'webp', pages = null, path = null } = {}) {
    const drive = await this._ensureDrive()
    path = path || await this.freePath(filename)
    const hash = sha256(data)
    await this._putBlob('sha256-' + hash, data)
    let previewPath
    if (preview) {
      previewPath = previewPathFor(path, previewExt)
      await this._putBlob(previewPath, preview)
    }
    await this.append({ type: 'publish-file', path, title, ...(bibtex ? { bibtex } : {}), size: data.byteLength, drive, version: 1, hash, ...(previewPath ? { preview: previewPath } : {}), ...(pages ? { pages } : {}) })
    return path
  }

  async addSignature (path, s, role = 'author') {
    const drive = await this._ensureDrive()
    const fpr = String(s.fingerprint).toUpperCase()
    const signature = signaturePathFor(path, fpr)
    const key = keyPathFor(fpr)
    await this._putBlob(signature, Buffer.from(s.signature))
    await this._putBlob(key, Buffer.from(s.key))
    await this.append({ type: 'add-signature', path, fingerprint: fpr, signature, key, signer: s.signer, email: s.email || null, source: s.source, created: s.created ?? null, role, drive })
  }

  async addTemplate ({ id = null, name, format, note, filename, data }) {
    const drive = await this._ensureDrive()
    id = id || randomBytes(6).toString('hex')
    const file = templatePathFor(id, templateFileName(filename))
    const hash = sha256(data)
    await this._putBlob('sha256-' + hash, data)
    await this.append({ type: 'set-template', id, name, format, ...(note !== undefined ? { note } : {}), file, drive, version: 1, hash, size: data.byteLength })
    return id
  }

  async readTemplate (id) {
    const t = await q.getTemplate(this.view, id)
    if (!t) throw new Error('That template is no longer offered.')
    const data = await this._getBlob('sha256-' + t.hash)
    if (!data) throw new Error('This template hasn’t reached this computer yet.')
    return data
  }

  async removeSignature (path, fingerprint) {
    const fpr = String(fingerprint).toUpperCase()
    await this.append({ type: 'remove-signature', path, fingerprint: fpr })
  }

  async updateKey (fingerprint, armored) {
    await this._ensureDrive()
    await this._putBlob(keyPathFor(String(fingerprint).toUpperCase()), Buffer.from(armored))
  }

  async setPreview (path, image, ext = 'webp', pages = null) {
    const drive = await this._ensureDrive()
    const previewPath = previewPathFor(path, ext)
    await this._putBlob(previewPath, image)
    await this.append({ type: 'update-file', path, preview: previewPath, previewDrive: drive, ...(pages ? { pages } : {}) })
    return previewPath
  }

  async comment (path, text) {
    const id = randomBytes(6).toString('hex')
    await this.append({ type: 'comment', path, id, text, ts: Date.now() })
    return id
  }

  /**
   * An article's approved bytes (checked against the fingerprint editors
   * signed off on), a proposal's bytes (`pending`), or a supporting file
   * (preview, signature, key) by path. The demo keeps one local store, so
   * `drive` only matters to the real app.
   */
  async readFile (path, { pending = false } = {}) {
    const entry = pending ? await q.getPending(this.view, path) : await q.getFile(this.view, path)
    if (pending && !entry) throw new Error('That proposal is no longer waiting.')
    let data = entry && entry.hash ? await this._getBlob('sha256-' + entry.hash) : null
    if (!data) data = await this._getBlob(path)
    if (!data) throw new Error('No such file in the drive: ' + path)
    if (entry && entry.hash && sha256(data) !== entry.hash) throw new Error('This file doesn’t match the version the editors approved.')
    return data
  }

  async _getBlob (name) {
    if (this.dir) {
      try { return await fs.readFile(this._blobFile(name)) } catch { return null }
    }
    const data = this.blobs.get(name)
    if (data) return data
    const cover = this.covers.get(name)
    return cover ? makePdf(cover) : null
  }

  async _putBlob (path, data) {
    if (this.dir) {
      // Temp file + rename, so a reader never sees half a file.
      const file = this._blobFile(path)
      await fs.writeFile(file + '.tmp', data)
      await fs.rename(file + '.tmp', file)
    } else {
      this.blobs.set(path, Buffer.from(data))
    }
  }

  sync () { return this._catchUp() }
  onUpdate (fn) { this.events.on('update', fn); return () => this.events.off('update', fn) }
  async close () {
    if (this._poll) clearInterval(this._poll)
    await this._q
  }
}

Object.assign(DemoApp.prototype, sharedMethods)

// ---- sample data --------------------------------------------------------------

const THINGS = [
  { name: 'Dishwasher', code: 'DW', shape: 'box' }, { name: 'Espresso machine', code: 'EM', shape: 'tall' },
  { name: 'Table saw', code: 'TS', shape: 'wide' }, { name: 'Furnace', code: 'GF', shape: 'tall' },
  { name: 'Water heater', code: 'WH', shape: 'tank' }, { name: 'Chest freezer', code: 'CF', shape: 'wide' },
  { name: 'Stand mixer', code: 'SM', shape: 'tall' }, { name: 'Cordless drill', code: 'CD', shape: 'tool' },
  { name: 'Lawn mower', code: 'LM', shape: 'wide' }, { name: 'Snow blower', code: 'SB', shape: 'wide' },
  { name: 'Dehumidifier', code: 'DH', shape: 'box' }, { name: 'Air purifier', code: 'AP', shape: 'tall' },
  { name: 'Bread maker', code: 'BM', shape: 'box' }, { name: 'Sewing machine', code: 'SW', shape: 'wide' },
  { name: 'Band saw', code: 'BS', shape: 'tall' }, { name: 'Garage door opener', code: 'GD', shape: 'wide' },
  { name: 'Thermostat', code: 'TH', shape: 'box' }, { name: 'Sump pump', code: 'SP', shape: 'tank' },
  { name: 'Pressure washer', code: 'PW', shape: 'tool' }, { name: 'Robot vacuum', code: 'RV', shape: 'wide' },
  { name: 'Induction cooktop', code: 'IC', shape: 'wide' }, { name: 'Range hood', code: 'RH', shape: 'wide' },
  { name: 'Heat pump', code: 'HP', shape: 'box' }, { name: 'Water softener', code: 'WS', shape: 'tank' },
  { name: 'Chainsaw', code: 'CS', shape: 'tool' }, { name: 'Generator', code: 'GN', shape: 'box' },
  { name: 'Turntable', code: 'TT', shape: 'wide' }, { name: 'Projector', code: 'PJ', shape: 'box' },
  { name: '3D printer', code: 'PR', shape: 'box' }, { name: 'Pellet grill', code: 'PG', shape: 'wide' },
  { name: 'Rice cooker', code: 'RC', shape: 'tank' }, { name: 'Treadmill', code: 'TM', shape: 'wide' }
]
const KINDS = ["owner's manual", 'installation guide', 'service manual', 'parts list', 'quick start', 'wiring diagram']
const BRANDS = ['Kestrel Home Appliances', 'Northfield Tool Company', 'Brightair Heating', 'Fenwick Coffee Machines', 'Halvorsen Outdoor Power', 'Lumen \\& Volt', 'Corvid Garden Works', 'Tidewater Pumps', 'Søndergaard Værktøj', 'Atlas Fitness Equipment']
const WRITERS = ['Aisha Bello', 'Tomás Ortega', 'Grace Lindqvist', 'Mei Chen', 'Rafael Duarte', 'Ingrid Nygaard', 'Olu Adeyemi', 'Jun Park']
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

// A demo BibTeX entry, formatted the way the server stores editors' entries.
function demoEntry (title, { key, author, organization, edition, year, month, url, abstract }) {
  const fields = { author, title: `{${title.replace(/[{}]/g, '')}}`, organization, edition, year, month, url, abstract }
  const order = Object.keys(fields).filter((k) => fields[k])
  return formatEntry({ type: 'manual', key, fields, order })
}
const DEMO_TEX = `\\documentclass[11pt]{article}
\\usepackage[margin=1in]{geometry}
\\usepackage{graphicx,booktabs}
\\title{Title of the procedure}
\\author{First Author \\and Second Author}
\\date{\\today}
\\begin{document}
\\maketitle
\\begin{abstract}
One paragraph: what the procedure covers, what equipment it applies to, and what was tested.
\\end{abstract}
\\section{Tools and parts}
\\section{Procedure}
\\section{Testing}
\\bibliographystyle{plain}
\\bibliography{refs}
\\end{document}
`
const DEMO_MD = `---
title: Title of the procedure
author:
  - First Author
  - Second Author
abstract: |
  One paragraph: what the procedure covers, what equipment it applies to, and what was tested.
bibliography: refs.bib
---

# Tools and parts

# Procedure

# Testing
`
const COMMENTS = [
  'The exploded view on page 6 is missing two washers.',
  'Torque values in the table are in inch-pounds, not foot-pounds.',
  'Worked for my unit, which is the older revision.',
  'Step 4 needs a T25 bit, which is not listed anywhere.',
  'Scan is a little blurry on the wiring page; the colors are readable though.',
  'The troubleshooting chart fixed my error code in five minutes.',
  'Filter part number has been superseded. The new one fits.',
  'Do the descale before the gasket swap, not after.'
]

function slug (s) { return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') }

function mulberry32 (a) {
  return function () {
    a |= 0; a = (a + 0x6D2B79F5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

// A two-page PDF that looks like a manual cover, so previews have something to show.
export function makePdf ({ title, kind, hue, shape, year }) {
  const esc = (t) => t.replace(/[()\\]/g, '').replace(/[^\x20-\x7e]/g, '')
  const [r, g, b] = hsl(hue, 0.35, 0.42)
  const drawing = {
    box: '196 250 220 230 re S 216 270 180 150 re S 216 440 180 24 re S 226 448 10 8 re f 246 448 10 8 re f 366 448 20 8 re f',
    tall: '236 230 140 290 re S 256 250 100 140 re S 286 410 40 40 re S 306 450 m 306 500 l S 266 520 80 0 re S',
    wide: '146 270 320 150 re S 166 290 120 110 re S 306 290 140 110 re S 176 420 m 436 420 l S 186 260 30 10 re f 396 260 30 10 re f',
    tank: '246 230 120 280 re S 246 510 m 306 540 l 366 510 l S 266 260 80 60 re S 286 360 40 40 re S 306 230 m 306 210 l S',
    tool: '186 330 220 70 re S 386 300 70 130 re S 196 400 m 236 470 l 296 470 l 296 400 l S 456 350 m 496 350 l S'
  }[shape] || ''
  const p1 = [
    `${r} ${g} ${b} rg 0 640 612 152 re f`,
    `1 1 1 rg BT /F2 30 Tf 48 724 Td (${esc(title)}) Tj ET`,
    `BT /F1 15 Tf 48 692 Td (${esc(kind.charAt(0).toUpperCase() + kind.slice(1))}) Tj ET`,
    `${r} ${g} ${b} RG 2.5 w ${drawing}`,
    `0.25 0.27 0.3 rg BT /F1 10 Tf 48 120 Td (Read all safety instructions before installation or use.) Tj ET`,
    `BT /F1 10 Tf 48 104 Td (Revision ${year}. Keep this manual with the appliance.) Tj ET`,
    `0.8 0.82 0.8 RG 1 w 48 140 m 564 140 l S`
  ].join('\n')
  const lines = ['Contents', '', '1  Safety', '2  Parts and features', '3  Installation', '4  Operation', '5  Care and cleaning', '6  Troubleshooting', '7  Specifications', '8  Warranty']
  const p2 = '0.13 0.16 0.18 rg ' + lines.map((l, i) => `BT /F${i === 0 ? 2 : 1} ${i === 0 ? 20 : 12} Tf 72 ${700 - i * 22} Td (${esc(l)}) Tj ET`).join('\n')
  const objs = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 5 0 R /Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R /F2 8 0 R >> >> >>',
    `<< /Length ${Buffer.byteLength(p1)} >>\nstream\n${p1}\nendstream`,
    `<< /Length ${Buffer.byteLength(p2)} >>\nstream\n${p2}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica-Bold >>'
  ]
  let out = '%PDF-1.4\n'
  const offsets = []
  objs.forEach((body, i) => {
    offsets.push(Buffer.byteLength(out))
    out += `${i + 1} 0 obj\n${body}\nendobj\n`
  })
  const xref = Buffer.byteLength(out)
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`
  for (const o of offsets) out += String(o).padStart(10, '0') + ' 00000 n \n'
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`
  return Buffer.from(out)
}

function hsl (h, s, l) {
  const k = (n) => (n + h / 30) % 12
  const a = s * Math.min(l, 1 - l)
  const f = (n) => l - a * Math.max(-1, Math.min(k(n) - 3, Math.min(9 - k(n), 1)))
  return [f(0), f(8), f(4)].map((v) => v.toFixed(3))
}
