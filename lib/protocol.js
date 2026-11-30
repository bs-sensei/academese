// The gated reducer for the comments/ratings Autobase.
//
// This file has NO dependencies on purpose: it is the trust boundary, and it
// has to be deterministic. Every honest peer runs exactly this code over the
// same linearized log and therefore arrives at the same view. A peer running a
// modified apply only corrupts its *own* view; it cannot change anyone else's.
//
// Two rules make the gating work:
//   1. Identity comes from `node.from.key` (the writer core that signed the
//      block), never from anything inside the payload.
//   2. Every permission decision reads only state that apply itself wrote into
//      the view, so it is replayable when Autobase reorders nodes.

// Version 2 adds editors, two-editor sign-off, takedowns, succession, seeders,
// member profiles and review requests. Version 1 operations are still accepted,
// so a shelf's existing history replays the same; version 1 peers must upgrade
// before anyone uses the new operations (they would refuse them).
export const VERSION = 2
const VERSIONS = new Set([1, 2])

const PATH_RE = /^\/[A-Za-z0-9._\-/ ]{1,200}$/ // no '!' so paths are safe inside view keys
const KEY_RE = /^[0-9a-f]{64}$/
const ID_RE = /^[A-Za-z0-9_-]{1,64}$/
const MAX_TEXT = 2000
const MAX_NAME = 64
const MAX_TITLE = 200
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const PREVIEW_PREFIX = '/previews/'
// OpenPGP fingerprints: v4 keys are 40 hex digits, v6 keys 64. Stored upper-case.
const FPR_RE = /^([0-9A-F]{40}|[0-9A-F]{64})$/
const EMAIL_RE = /^[^\s@<>]{1,64}@[^\s@<>]{1,190}$/
// Where a signer's key was found: a VKS keyserver (keys.openpgp.org), an HKP
// keyserver, the signer's domain (WKD), or a key file the submitter sent.
const SOURCE_KINDS = new Set(['vks', 'hkp', 'wkd', 'file'])
const MAX_SIZE = 2 ** 40
const MAX_BIBTEX = 16 * 1024 // matches lib/bibtex.js
const HASH_RE = /^[0-9a-f]{64}$/ // SHA-256 of a file's bytes
const MAX_PGP_KEY = 32 * 1024
const SIG_ROLES = new Set(['author', 'editor', 'reviewer'])
const DAY = 86400000
// A witness may move the clock forward at most this far per entry, so one
// faulty seeder can't jump straight past the dead man's switch.
const MAX_WITNESS_STEP = 2 * DAY

// The journal's details, set by the administrator: what a public website,
// an indexer or a DOI registration needs. [field, max length]
export const JOURNAL_FIELDS = [
  ['title', 200], ['description', 4000], ['publisher', 200], ['issn', 9], ['contact', 254],
  ['license', 40], ['peerReview', 8000], ['ethics', 8000], ['zenodoCommunity', 100]
]
export const LICENSES = ['CC-BY-4.0', 'CC-BY-SA-4.0', 'CC-BY-NC-4.0', 'CC-BY-NC-SA-4.0', 'CC-BY-ND-4.0', 'CC-BY-NC-ND-4.0', 'CC0-1.0', 'all-rights-reserved']
const ISSN_RE = /^\d{4}-\d{3}[\dX]$/
const SITE_URL_RE = /^https?:\/\/[^\s"'<>\\]{1,290}$/
const COMMUNITY_RE = /^[a-z0-9_-]{1,100}$/

// Author templates: what format each one is for. The page shows them in this order.
export const TEMPLATE_FORMATS = ['latex', 'word', 'odt', 'markdown', 'rmarkdown', 'quarto', 'sweave', 'org', 'typst', 'bibtex', 'csl', 'other']
const MAX_TEMPLATES = 60
const MAX_TEMPLATE_SIZE = 50 * 1024 * 1024
export const templatePathFor = (id, filename) => `/templates/${id}/${filename}`
const TEMPLATE_FILE_RE = /^[A-Za-z0-9._ -]{1,120}$/
/** A file name that's safe in a drive path, keeping its extension. */
export function templateFileName (name) {
  const base = String(name || '').split(/[\\/]/).pop().normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  const clean = base.replace(/[^A-Za-z0-9._ -]+/g, '-').replace(/^[.\s-]+/, '').trim()
  if (!clean) return 'template'
  const dot = clean.lastIndexOf('.')
  if (clean.length <= 120) return clean
  const ext = dot > 0 ? clean.slice(dot).slice(0, 20) : ''
  return clean.slice(0, 120 - ext.length) + ext
}

// Where a file's detached signatures and their signers' public keys live in
// the drive. One key file per signer, shared by every manual they sign.
export function signaturePathFor (path, fingerprint) { return '/signatures' + path + '/' + fingerprint + '.asc' }
export function keyPathFor (fingerprint) { return '/keys/' + fingerprint + '.asc' }

// Where a file's page-1 preview lives in the drive.
const PREVIEW_EXTS = new Set(['webp', 'png', 'jpg'])
export function previewPathFor (path, ext) {
  return PREVIEW_PREFIX.slice(0, -1) + path + '.' + (PREVIEW_EXTS.has(ext) ? ext : 'webp')
}

export function toHex (u8) {
  let s = ''
  for (const b of u8) s += b.toString(16).padStart(2, '0')
  return s
}

function defaultHexToKey (hex) {
  const out = new Uint8Array(hex.length / 2)
  for (let i = 0; i < out.length; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
  return out
}

const pad = (n) => String(n).padStart(12, '0')

// View key layout (Hyperbee, utf-8 keys, json values):
//   meta!admin                      -> hex key of the admin writer
//   meta!drive                      -> hex key of the published Hyperdrive
//   meta!seq / meta!rejects         -> counters
//   member!<writerHex>              -> { name, role, active }
//   meta!fileSeq                    -> counter (publication order)
//   file!<path>                     -> { title, submittedBy, submittedAt, preview, pages, bibtex, size, seq, published }
//   comment!<path>!<seq>            -> { path, author, authorName, id, text, ts, hidden, hiddenBy }
//   cid!<authorHex>!<id>            -> "comment!<path>!<seq>"   (lookup index)
//   rating!<path>!<writerHex>       -> { stars }
//   stats!<path>                    -> { count, sum, comments }   (ratings + visible comments)
//   sig!<path>!<FINGERPRINT>        -> { fingerprint, signature, key, signer, email, source: { kind, ref }, created }
//                                      (the owner's record; every viewer re-verifies the signature themselves)
//   reject!<seq>                    -> { from, type, reason }   (debug log of refused ops)
// Version 2:
//   member!<w>.role                 -> 'admin' | 'editor' | 'member' | 'seeder'; .indexer
//   drive!<w> / driveOwner!<drive>  -> each editor's own drive (files they publish live there)
//   pending!<path>                  -> a proposal awaiting sign-off: { ...file fields, proposer, approvals, required }
//   file!<path>.state               -> 'live' | 'suspended' | 'revoked' (.published mirrors 'live')
//   file!<path>.{drive,version,hash}-> where the approved bytes are, pinned, and their SHA-256
//   profile!<w>                     -> { fingerprint, key (armored public key), name, email }
//   request!<n>                     -> { id, reviewer, by, title, ts, fileSeq, open, outcome }
//   meta!succession                 -> { successor, deadman, days }
//   meta!dms                        -> { lastWitness, adminSeen, adminSinceWitness }  (seeders' clock)
//   meta!handover                   -> { from, to, reason }   (the most recent change of administrator)
//   template!<id>                   -> an author template: { id, name, format, note, file, drive, version,
//                                      hash, size, addedBy }; the file lives in that editor's drive
//   meta!journal                    -> the journal's public details: title, description, publisher,
//                                      issn, contact, license, peerReview, ethics, site { public, url },
//                                      zenodoCommunity (see JOURNAL_FIELDS)
export const keys = {
  member: (w) => `member!${w}`,
  file: (p) => `file!${p}`,
  comment: (p, seq) => `comment!${p}!${pad(seq)}`,
  commentPrefix: (p) => `comment!${p}!`,
  cid: (w, id) => `cid!${w}!${id}`,
  rating: (p, w) => `rating!${p}!${w}`,
  stats: (p) => `stats!${p}`,
  sig: (p, fpr) => `sig!${p}!${fpr}`,
  sigPrefix: (p) => `sig!${p}!`,
  pending: (p) => `pending!${p}`,
  drive: (w) => `drive!${w}`,
  driveOwner: (d) => `driveOwner!${d}`,
  profile: (w) => `profile!${w}`,
  request: (n) => `request!${pad(n)}`,
  template: (id) => `template!${id}`
}

export function makeApply ({ hexToKey = defaultHexToKey } = {}) {
  return async function apply (nodes, view, host) {
    for (const node of nodes) {
      if (node.value === null || node.value === undefined) continue // indexer acks
      const from = toHex(node.from.key)
      const op = node.value
      let reason
      try {
        reason = await applyOne(op, from, view, host, hexToKey)
      } catch (err) {
        // Something the host refused (e.g. removing the last indexer). Record it
        // rather than throwing, because throwing would wedge apply for everyone.
        reason = 'host-error: ' + (err && err.message)
      }
      if (reason) await recordReject(view, from, op, reason)
    }
  }
}

async function applyOne (op, from, view, host, hexToKey) {
  if (!isObject(op) || !VERSIONS.has(op.v) || typeof op.type !== 'string') return 'malformed'

  const admin = await getVal(view, 'meta!admin')

  if (op.type === 'init') {
    if (admin) return 'already-initialized'
    // Before init, the only writer that exists is the bootstrap writer (the
    // creator), and nobody can be added until an admin exists. So whoever
    // writes the first accepted init is by construction the creator.
    const name = cleanName(op.name) || 'admin'
    if (op.drive !== undefined && !KEY_RE.test(op.drive)) return 'bad-drive-key'
    await view.put('meta!admin', from)
    // The bootstrap writer is Autobase's first indexer.
    await view.put(keys.member(from), { name, role: 'admin', active: true, indexer: true })
    if (op.drive !== undefined) {
      await view.put('meta!drive', op.drive)
      await registerDrive(view, from, op.drive)
    }
    return null
  }

  if (!admin) return 'not-initialized'
  const isAdmin = from === admin
  const member = await getVal(view, keys.member(from))
  if (!member || !member.active) return 'not-a-member'
  const isEditor = isAdmin || member.role === 'editor'
  // Seeders keep copies and vouch for the time; they don't take part otherwise.
  if (member.role === 'seeder' && op.type !== 'witness' && op.type !== 'set-profile') return 'seeder-only'

  switch (op.type) {
    // ---- the administrator -------------------------------------------------
    case 'set-drive': {
      // Version 1: the administrator's drive. Kept so old logs replay the same.
      if (!isAdmin) return 'admin-only'
      if (!KEY_RE.test(op.drive)) return 'bad-drive-key'
      await view.put('meta!drive', op.drive)
      const owner = await getVal(view, keys.driveOwner(op.drive))
      if (!owner) await registerDrive(view, from, op.drive)
      return null
    }

    case 'add-editor': {
      if (!isAdmin) return 'admin-only'
      if (!KEY_RE.test(op.key)) return 'bad-key'
      if (op.key === admin) return 'is-admin'
      const existing = await getVal(view, keys.member(op.key))
      if (existing && existing.active && existing.role === 'editor') return 'already-editor'
      if (existing && existing.active && existing.role === 'seeder') return 'is-seeder'
      const name = cleanName(op.name) || (existing && existing.name)
      if (!name) return 'bad-name'
      if (!existing || !existing.active) await host.addWriter(hexToKey(op.key), { indexer: false })
      await view.put(keys.member(op.key), { ...(existing || {}), name, role: 'editor', active: true, indexer: !!(existing && existing.active && existing.indexer) })
      return null
    }

    case 'remove-editor': {
      if (!isAdmin) return 'admin-only'
      const existing = KEY_RE.test(op.key) && await getVal(view, keys.member(op.key))
      if (!existing || !existing.active || existing.role !== 'editor') return 'not-an-editor'
      await view.put(keys.member(op.key), { ...existing, role: 'member' })
      await dropSuccessor(view, op.key)
      return null
    }

    case 'add-seeder': {
      if (!isAdmin) return 'admin-only'
      if (!KEY_RE.test(op.key)) return 'bad-key'
      if (op.key === admin) return 'is-admin'
      const existing = await getVal(view, keys.member(op.key))
      if (existing && existing.active) return 'already-member'
      const name = cleanName(op.name) || 'Seeder'
      // A seeder is always online, so it helps confirm the log.
      await host.addWriter(hexToKey(op.key), { indexer: true })
      await view.put(keys.member(op.key), { name, role: 'seeder', active: true, indexer: true })
      return null
    }

    case 'set-indexer': {
      if (!isAdmin) return 'admin-only'
      const target = KEY_RE.test(op.key) && await getVal(view, keys.member(op.key))
      if (!target || !target.active || target.role === 'member') return 'not-editor-or-seeder'
      const on = op.on === true
      if (!!target.indexer === on) return null
      if (on) {
        await host.addWriter(hexToKey(op.key), { indexer: true })
      } else {
        // Re-add as a plain writer: no longer confirms, still writes.
        await host.removeWriter(hexToKey(op.key))
        await host.addWriter(hexToKey(op.key), { indexer: false })
      }
      await view.put(keys.member(op.key), { ...target, indexer: on })
      return null
    }

    case 'set-succession': {
      if (!isAdmin) return 'admin-only'
      const successor = op.successor === null || op.successor === undefined ? null : op.successor
      if (successor !== null) {
        const m = KEY_RE.test(successor) && await getVal(view, keys.member(successor))
        if (!m || !m.active || m.role !== 'editor') return 'successor-not-editor'
      }
      const deadman = op.deadman === true
      const days = op.days === undefined ? 60 : op.days
      if (!Number.isInteger(days) || days < 7 || days > 3650) return 'bad-days'
      if (deadman && !successor) return 'deadman-needs-successor'
      await view.put('meta!succession', { successor, deadman, days })
      // Changing the settings counts as the administrator being here.
      const dms = await getDms(view)
      await view.put('meta!dms', { ...dms, adminSinceWitness: true })
      return null
    }

    case 'transfer-admin': {
      if (!isAdmin) return 'admin-only'
      const to = KEY_RE.test(op.to) && await getVal(view, keys.member(op.to))
      if (!to || !to.active || to.role !== 'editor') return 'not-an-editor'
      await transferAdmin(view, from, op.to, 'handover')
      return null
    }

    case 'set-journal': {
      if (!isAdmin) return 'admin-only'
      const next = await journalDetails(op, (await getVal(view, 'meta!journal')) || {})
      if (typeof next === 'string') return next
      await view.put('meta!journal', next)
      return null
    }

    case 'checkin': {
      if (!isAdmin) return 'admin-only'
      const dms = await getDms(view)
      await view.put('meta!dms', { ...dms, adminSinceWitness: true })
      await view.put('meta!checkin', { ts: Number.isFinite(op.ts) ? op.ts : 0 }) // display only
      return null
    }

    // ---- seeders -------------------------------------------------------------
    case 'witness': {
      if (member.role !== 'seeder') return 'seeders-only'
      if (!Number.isSafeInteger(op.ts) || op.ts <= 0) return 'bad-ts'
      const dms = await getDms(view)
      if (op.ts <= dms.lastWitness) return null // late or duplicate: the clock only moves forward
      const ts = dms.lastWitness ? Math.min(op.ts, dms.lastWitness + MAX_WITNESS_STEP) : op.ts
      // The administrator counts as seen at the first witness after any sign
      // of them, so a seeder that was offline can never make them look absent.
      const adminSeen = dms.adminSinceWitness || !dms.adminSeen ? ts : dms.adminSeen
      const next = { lastWitness: ts, adminSeen, adminSinceWitness: false }
      await view.put('meta!dms', next)
      const succ = await getVal(view, 'meta!succession')
      if (succ && succ.deadman && succ.successor && ts - adminSeen >= succ.days * DAY) {
        const m = await getVal(view, keys.member(succ.successor))
        if (m && m.active && m.role === 'editor') await transferAdmin(view, admin, succ.successor, 'dead-man')
      }
      return null
    }

    // ---- editors (the administrator is one too) ----------------------------
    case 'register-drive': {
      if (!isEditor) return 'editors-only'
      if (!KEY_RE.test(op.drive)) return 'bad-drive-key'
      const mine = await getVal(view, keys.drive(from))
      if (mine === op.drive) return null
      if (mine) return 'drive-already-set'
      if (await getVal(view, keys.driveOwner(op.drive))) return 'drive-taken'
      await registerDrive(view, from, op.drive)
      return null
    }

    case 'add-writer': {
      if (!isEditor) return 'editors-only'
      if (!KEY_RE.test(op.key)) return 'bad-key'
      if (op.key === admin) return 'is-admin'
      const existing = await getVal(view, keys.member(op.key))
      if (existing && existing.active) return 'already-member'
      const name = cleanName(op.name)
      if (!name) return 'bad-name'
      // Members are non-indexers: they can write, but only indexers' acks
      // finalize ordering.
      await host.addWriter(hexToKey(op.key), { indexer: false })
      await view.put(keys.member(op.key), { name, role: 'member', active: true, indexer: false })
      return null
    }

    case 'remove-writer': {
      if (!isEditor) return 'editors-only'
      if (!KEY_RE.test(op.key)) return 'bad-key'
      if (op.key === admin) return 'is-admin'
      const existing = await getVal(view, keys.member(op.key))
      if (!existing || !existing.active) return 'not-a-member'
      // Editors manage reviewers; only the administrator removes editors and seeders.
      if (!isAdmin && existing.role !== 'member') return 'admin-only'
      await host.removeWriter(hexToKey(op.key))
      await view.put(keys.member(op.key), { ...existing, active: false, indexer: false })
      await dropSuccessor(view, op.key)
      return null
    }

    case 'publish-file': {
      if (!isEditor) return 'editors-only'
      if (!validPath(op.path)) return 'bad-path'
      const existing = await getVal(view, keys.file(op.path))
      const meta = fileMeta(op, existing || {})
      if (typeof meta === 'string') return meta
      if (op.size !== undefined && !(Number.isInteger(op.size) && op.size >= 0 && op.size <= MAX_SIZE)) return 'bad-size'
      const where = await fileLocation(view, op, from, isAdmin)
      if (typeof where === 'string') return where
      const pending = await getVal(view, keys.pending(op.path))
      if (pending && pending.proposer !== from) return 'pending-exists'
      const entry = {
        ...meta,
        ...where,
        size: op.size === undefined ? null : op.size,
        proposer: from,
        approvals: [from],
        // Proposer plus one other editor, once there is another editor to ask.
        required: (await countEditors(view)) >= 2 ? 2 : 1
      }
      if (entry.required <= 1) return goLive(view, op.path, entry)
      await view.put(keys.pending(op.path), entry)
      return null
    }

    case 'approve': {
      if (!isEditor) return 'editors-only'
      const p = validPath(op.path) && await getVal(view, keys.pending(op.path))
      if (!p) return 'no-such-proposal'
      if (op.hash !== p.hash) return 'hash-mismatch' // sign-off covers these exact bytes
      if (p.approvals.includes(from)) return 'already-approved'
      if (!(await isActiveEditor(view, p.proposer))) return 'proposer-not-editor'
      const approvals = [...p.approvals, from]
      if (approvals.length >= p.required) return goLive(view, op.path, { ...p, approvals })
      await view.put(keys.pending(op.path), { ...p, approvals })
      return null
    }

    case 'withdraw': {
      // Any editor can turn a proposal down; it never reached members.
      if (!isEditor) return 'editors-only'
      const p = validPath(op.path) && await getVal(view, keys.pending(op.path))
      if (!p) return 'no-such-proposal'
      await view.del(keys.pending(op.path))
      return null
    }

    case 'add-signature': {
      if (!isEditor) return 'editors-only'
      const file = validPath(op.path) && await getVal(view, keys.file(op.path))
      if (!file) return 'no-such-file'
      const fpr = typeof op.fingerprint === 'string' ? op.fingerprint.toUpperCase() : ''
      if (!FPR_RE.test(fpr)) return 'bad-fingerprint'
      if (op.signature !== signaturePathFor(op.path, fpr) || op.key !== keyPathFor(fpr)) return 'bad-signature-path'
      if (typeof op.signer !== 'string' || !op.signer.trim()) return 'bad-signer'
      if (op.email !== undefined && op.email !== null && !(typeof op.email === 'string' && EMAIL_RE.test(op.email))) return 'bad-email'
      const src = op.source
      if (!isObject(src) || !SOURCE_KINDS.has(src.kind) || typeof src.ref !== 'string' || src.ref.length > 300) return 'bad-source'
      if (op.created !== undefined && op.created !== null && !(Number.isInteger(op.created) && op.created >= 0 && op.created < 2 ** 33)) return 'bad-created'
      const role = op.role === undefined ? 'author' : op.role
      if (!SIG_ROLES.has(role)) return 'bad-role'
      // The signature and key files live in the adding editor's own drive.
      const drive = await ownDrive(view, from, isAdmin, op.drive)
      if (!drive) return 'no-drive'
      await view.put(keys.sig(op.path, fpr), {
        fingerprint: fpr,
        signature: op.signature,
        key: op.key,
        signer: op.signer.trim().slice(0, 200),
        email: op.email || null,
        source: { kind: src.kind, ref: src.ref },
        created: op.created ?? null,
        role,
        drive,
        addedBy: from
      })
      return null
    }

    case 'remove-signature': {
      const fpr = typeof op.fingerprint === 'string' ? op.fingerprint.toUpperCase() : ''
      if (!validPath(op.path) || !FPR_RE.test(fpr)) return 'malformed'
      if (!isEditor) return 'editors-only'
      const sig = await getVal(view, keys.sig(op.path, fpr))
      if (!sig) return 'no-such-signature'
      // Editors remove signatures they added; the administrator removes any.
      if (!isAdmin && sig.addedBy !== from) return 'admin-only'
      await view.del(keys.sig(op.path, fpr))
      return null
    }

    case 'update-file': {
      if (!isEditor) return 'editors-only'
      const file = validPath(op.path) && await getVal(view, keys.file(op.path))
      if (!file) return 'no-such-file'
      const meta = fileMeta(op, file)
      if (typeof meta === 'string') return meta
      const next = { ...file, ...meta }
      if (op.preview !== undefined && op.preview !== null) {
        // A preview lives in the drive of whoever made it.
        const drive = await ownDrive(view, from, isAdmin, op.previewDrive)
        if (!drive) return 'no-drive'
        next.previewDrive = drive
      }
      await view.put(keys.file(op.path), next)
      return null
    }

    case 'suspend': {
      // Any editor can take an article down at once; bringing it back is harder.
      if (!isEditor) return 'editors-only'
      const file = validPath(op.path) && await getVal(view, keys.file(op.path))
      if (!file) return 'no-such-file'
      if (stateOf(file) !== 'live') return 'not-live'
      await view.put(keys.file(op.path), { ...file, state: 'suspended', published: false, takenDownBy: from, restoreBy: [] })
      return null
    }

    case 'unpublish-file': // version 1 name
    case 'revoke': {
      if (!isAdmin) return 'admin-only'
      const file = validPath(op.path) && await getVal(view, keys.file(op.path))
      if (!file) return 'no-such-file'
      if (stateOf(file) === 'revoked') return null
      await view.put(keys.file(op.path), { ...file, state: 'revoked', published: false, takenDownBy: from, restoreBy: [] })
      return null
    }

    case 'restore': {
      if (!isEditor) return 'editors-only'
      const file = validPath(op.path) && await getVal(view, keys.file(op.path))
      if (!file) return 'no-such-file'
      if (stateOf(file) === 'live') return 'already-live'
      // The administrator can override; otherwise the proposer plus one other editor.
      if (isAdmin) return putLive(view, op.path, file)
      const restoreBy = [...new Set([...(file.restoreBy || []), from])]
      const proposerOk = file.proposer && restoreBy.includes(file.proposer) && await isActiveEditor(view, file.proposer)
      if (proposerOk && restoreBy.length >= 2) return putLive(view, op.path, file)
      await view.put(keys.file(op.path), { ...file, restoreBy })
      return null
    }

    case 'review-request': {
      if (!isEditor) return 'editors-only'
      const reviewer = KEY_RE.test(op.reviewer) && await getVal(view, keys.member(op.reviewer))
      if (!reviewer || !reviewer.active || reviewer.role === 'seeder') return 'not-a-member'
      const title = typeof op.title === 'string' ? op.title.trim().slice(0, MAX_TITLE) : ''
      if (!title) return 'bad-title'
      const n = ((await getVal(view, 'meta!requests')) || 0) + 1
      await view.put('meta!requests', n)
      await view.put(keys.request(n), {
        id: n,
        reviewer: op.reviewer,
        by: from,
        title,
        ts: Number.isFinite(op.ts) ? op.ts : 0, // display only
        fileSeq: (await getVal(view, 'meta!fileSeq')) || 0,
        open: true,
        outcome: null
      })
      return null
    }

    case 'review-request-close': {
      if (!isEditor) return 'editors-only'
      const r = Number.isInteger(op.id) && await getVal(view, keys.request(op.id))
      if (!r) return 'no-such-request'
      if (!r.open) return null
      const outcome = ['done', 'declined', 'cancelled'].includes(op.outcome) ? op.outcome : 'done'
      await view.put(keys.request(op.id), { ...r, open: false, outcome })
      return null
    }

    case 'set-template': {
      // Editors keep the journal's templates for authors (add, or replace by id).
      if (!isEditor) return 'editors-only'
      if (typeof op.id !== 'string' || !ID_RE.test(op.id)) return 'bad-template-id'
      const name = typeof op.name === 'string' ? op.name.trim().slice(0, 100) : ''
      if (!name) return 'bad-template-name'
      if (!TEMPLATE_FORMATS.includes(op.format)) return 'bad-template-format'
      if (op.note !== undefined && (typeof op.note !== 'string' || op.note.length > 1000)) return 'bad-template-note'
      const filename = typeof op.file === 'string' ? op.file.split('/').pop() : ''
      if (!TEMPLATE_FILE_RE.test(filename) || filename.startsWith('.') || op.file !== templatePathFor(op.id, filename)) return 'bad-template-file'
      if (typeof op.hash !== 'string' || !HASH_RE.test(op.hash)) return 'bad-hash'
      if (!Number.isInteger(op.size) || op.size < 1 || op.size > MAX_TEMPLATE_SIZE) return 'bad-template-size'
      if (op.version !== undefined && !(Number.isSafeInteger(op.version) && op.version >= 0)) return 'bad-version'
      const drive = await ownDrive(view, from, isAdmin, op.drive)
      if (!drive) return op.drive ? 'not-your-drive' : 'no-drive'
      const existing = await getVal(view, keys.template(op.id))
      if (!existing) {
        let n = 0
        for await (const _ of view.createReadStream({ gt: 'template!', lt: 'template!\xff' })) n++ // eslint-disable-line no-unused-vars
        if (n >= MAX_TEMPLATES) return 'too-many-templates'
      }
      await view.put(keys.template(op.id), {
        id: op.id,
        name,
        format: op.format,
        note: typeof op.note === 'string' ? op.note.trim() : (existing ? existing.note : ''),
        file: op.file,
        drive,
        version: op.version ?? null,
        hash: op.hash,
        size: op.size,
        addedBy: from
      })
      return null
    }

    case 'remove-template': {
      if (!isEditor) return 'editors-only'
      if (typeof op.id !== 'string' || !ID_RE.test(op.id)) return 'bad-template-id'
      if (!(await getVal(view, keys.template(op.id)))) return 'no-such-template'
      await view.del(keys.template(op.id))
      return null
    }

    // ---- everyone on the shelf -----------------------------------------------
    case 'set-profile': {
      if (op.key === '' || op.key === null) {
        await view.del(keys.profile(from))
        return null
      }
      const fpr = typeof op.fingerprint === 'string' ? op.fingerprint.toUpperCase() : ''
      if (!FPR_RE.test(fpr)) return 'bad-fingerprint'
      if (typeof op.key !== 'string' || op.key.length > MAX_PGP_KEY || !op.key.startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----') || /PRIVATE KEY/.test(op.key)) return 'bad-public-key'
      if (op.email !== undefined && op.email !== null && !(typeof op.email === 'string' && EMAIL_RE.test(op.email))) return 'bad-email'
      // Name and email are what the key says; every viewer re-reads the key to check.
      await view.put(keys.profile(from), {
        fingerprint: fpr,
        key: op.key,
        name: typeof op.name === 'string' ? op.name.trim().slice(0, 200) : '',
        email: op.email || null
      })
      return null
    }

    case 'comment': {
      if (!(await isPublished(view, op.path))) return 'file-not-published'
      if (typeof op.id !== 'string' || !ID_RE.test(op.id)) return 'bad-id'
      if (typeof op.text !== 'string') return 'bad-text'
      const text = op.text.trim()
      if (!text || text.length > MAX_TEXT) return 'bad-text'
      if (await view.get(keys.cid(from, op.id))) return 'duplicate-id'

      const seq = ((await getVal(view, 'meta!seq')) || 0) + 1
      await view.put('meta!seq', seq)
      const k = keys.comment(op.path, seq)
      await view.put(k, {
        path: op.path,
        author: from, // from the signature, not the payload
        authorName: member.name,
        id: op.id,
        text,
        ts: Number.isFinite(op.ts) ? op.ts : 0, // client-claimed; display only
        hidden: false,
        hiddenBy: null
      })
      await view.put(keys.cid(from, op.id), k)
      const stats = await getStats(view, op.path)
      stats.comments += 1
      await view.put(keys.stats(op.path), stats)
      return null
    }

    case 'hide-comment': {
      if (!KEY_RE.test(op.author) || typeof op.id !== 'string') return 'malformed'
      if (from !== op.author && !isEditor) return 'not-author-or-admin'
      const k = await getVal(view, keys.cid(op.author, op.id))
      if (!k) return 'no-such-comment'
      const c = await getVal(view, k)
      if (c.hidden) return 'already-hidden'
      await view.put(k, { ...c, hidden: true, hiddenBy: from })
      const stats = await getStats(view, c.path)
      stats.comments = Math.max(0, stats.comments - 1)
      await view.put(keys.stats(c.path), stats)
      return null
    }

    case 'rate': {
      if (!(await isPublished(view, op.path))) return 'file-not-published'
      if (!Number.isInteger(op.stars) || op.stars < 1 || op.stars > 5) return 'bad-stars'
      const rk = keys.rating(op.path, from)
      const prev = await getVal(view, rk)
      const stats = await getStats(view, op.path)
      if (prev) stats.sum -= prev.stars
      else stats.count += 1
      stats.sum += op.stars
      await view.put(rk, { stars: op.stars })
      await view.put(keys.stats(op.path), stats)
      return null
    }

    default:
      return 'unknown-type'
  }
}

// ---- helpers for version 2 ----------------------------------------------------

async function registerDrive (view, writer, drive) {
  await view.put(keys.drive(writer), drive)
  await view.put(keys.driveOwner(drive), writer)
}

// The drive a writer's files live in: their registered drive, or for the
// administrator, the shelf's original drive. `claimed`, if given, must match.
async function ownDrive (view, writer, isAdmin, claimed) {
  let drive = await getVal(view, keys.drive(writer))
  if (!drive && isAdmin) drive = await getVal(view, 'meta!drive')
  if (!drive) return null
  if (claimed !== undefined && claimed !== null && claimed !== drive) return null
  return drive
}

// Where a published file's bytes are: the proposer's own drive, pinned to a
// version and a SHA-256 when given (version 1 entries have neither).
async function fileLocation (view, op, from, isAdmin) {
  const drive = await ownDrive(view, from, isAdmin, op.drive)
  if (!drive) return op.drive ? 'not-your-drive' : 'no-drive'
  const out = { drive }
  if (op.hash !== undefined) {
    if (typeof op.hash !== 'string' || !HASH_RE.test(op.hash)) return 'bad-hash'
    out.hash = op.hash
  }
  if (op.version !== undefined) {
    if (!Number.isSafeInteger(op.version) || op.version < 0) return 'bad-version'
    out.version = op.version
  }
  if (op.preview !== undefined && op.preview !== null) out.previewDrive = drive
  return out
}

async function goLive (view, path, p) {
  const existing = await getVal(view, keys.file(path))
  let seq = existing && existing.seq
  if (!seq) {
    seq = ((await getVal(view, 'meta!fileSeq')) || 0) + 1
    await view.put('meta!fileSeq', seq)
  }
  // New bytes at the same path: old signatures can't vouch for them.
  if (existing) await clearSignatures(view, path)
  const { required, ...rest } = p
  await view.put(keys.file(path), { ...(existing || {}), ...rest, seq, state: 'live', published: true, takenDownBy: null, restoreBy: [] })
  await view.del(keys.pending(path))
  return null
}

async function putLive (view, path, file) {
  await view.put(keys.file(path), { ...file, state: 'live', published: true, takenDownBy: null, restoreBy: [] })
  return null
}

const stateOf = (file) => file.state || (file.published ? 'live' : 'revoked')

async function isActiveEditor (view, w) {
  const m = await getVal(view, keys.member(w))
  return !!(m && m.active && (m.role === 'editor' || m.role === 'admin'))
}

async function countEditors (view) {
  let n = 0
  for await (const { value } of view.createReadStream({ gt: 'member!', lt: 'member!\xff' })) {
    if (value.active && (value.role === 'editor' || value.role === 'admin')) n++
  }
  return n
}

async function getDms (view) {
  const d = (await getVal(view, 'meta!dms')) || {}
  return { lastWitness: d.lastWitness || 0, adminSeen: d.adminSeen || 0, adminSinceWitness: d.adminSinceWitness !== false }
}

async function dropSuccessor (view, w) {
  const succ = await getVal(view, 'meta!succession')
  if (succ && succ.successor === w) await view.put('meta!succession', { ...succ, successor: null, deadman: false })
}

// Exactly one administrator at a time: the old one stays on as an editor.
async function transferAdmin (view, from, to, reason) {
  const old = await getVal(view, keys.member(from))
  const next = await getVal(view, keys.member(to))
  await view.put('meta!admin', to)
  if (old) await view.put(keys.member(from), { ...old, role: 'editor' })
  await view.put(keys.member(to), { ...next, role: 'admin' })
  // The new administrator names their own successor.
  await view.put('meta!succession', { successor: null, deadman: false, days: 60 })
  const dms = await getDms(view)
  await view.put('meta!dms', { ...dms, adminSinceWitness: true })
  await view.put('meta!handover', { from, to, reason })
}

async function recordReject (view, from, op, reason) {
  const n = ((await getVal(view, 'meta!rejects')) || 0) + 1
  await view.put('meta!rejects', n)
  await view.put(`reject!${pad(n)}`, {
    from,
    type: isObject(op) && typeof op.type === 'string' ? op.type.slice(0, 32) : null,
    reason
  })
}

// Validates and normalizes the descriptive fields of a file. Fields left
// undefined keep their value from `base`. Returns a reason string on failure.
function fileMeta (op, base) {
  const out = {
    title: base.title || '',
    submittedBy: base.submittedBy || '',
    submittedAt: base.submittedAt || '',
    preview: base.preview || null,
    pages: base.pages || null,
    bibtex: base.bibtex || ''
  }
  if (op.title !== undefined) {
    if (typeof op.title !== 'string') return 'bad-title'
    out.title = op.title.trim().slice(0, MAX_TITLE)
  }
  if (op.submittedBy !== undefined) {
    if (typeof op.submittedBy !== 'string') return 'bad-submitter'
    out.submittedBy = op.submittedBy.trim().slice(0, MAX_NAME)
  }
  if (op.submittedAt !== undefined) {
    if (op.submittedAt !== '' && !validDate(op.submittedAt)) return 'bad-date'
    out.submittedAt = op.submittedAt
  }
  if (op.preview !== undefined) {
    if (op.preview !== null && !(validPath(op.preview) && op.preview.startsWith(PREVIEW_PREFIX))) return 'bad-preview'
    out.preview = op.preview
  }
  if (op.bibtex !== undefined) {
    // The API checks it parses; here we only bound it, to stay cheap and deterministic.
    if (typeof op.bibtex !== 'string' || op.bibtex.length > MAX_BIBTEX) return 'bad-bibtex'
    out.bibtex = op.bibtex
  }
  if (op.pages !== undefined) {
    if (op.pages !== null && !(Number.isInteger(op.pages) && op.pages >= 1 && op.pages <= 100000)) return 'bad-pages'
    out.pages = op.pages
  }
  return out
}

// Validates the journal's details. Fields left undefined keep their value.
// An empty string clears a field. Returns a reason string on failure.
function journalDetails (op, base) {
  const out = {}
  for (const [name, max] of JOURNAL_FIELDS) {
    const v = op[name]
    if (v === undefined) { out[name] = typeof base[name] === 'string' ? base[name] : ''; continue }
    if (typeof v !== 'string' || v.length > max) return 'bad-journal-' + name
    out[name] = v.trim()
  }
  out.issn = out.issn.toUpperCase()
  if (out.issn && !ISSN_RE.test(out.issn)) return 'bad-journal-issn'
  if (out.contact && !EMAIL_RE.test(out.contact)) return 'bad-journal-contact'
  if (out.license && !LICENSES.includes(out.license)) return 'bad-journal-license'
  if (out.zenodoCommunity && !COMMUNITY_RE.test(out.zenodoCommunity)) return 'bad-journal-zenodoCommunity'
  const baseSite = isObject(base.site) ? base.site : {}
  const site = { public: baseSite.public === true, url: typeof baseSite.url === 'string' ? baseSite.url : '' }
  if (op.site !== undefined) {
    if (!isObject(op.site)) return 'bad-journal-site'
    if (op.site.public !== undefined) {
      if (typeof op.site.public !== 'boolean') return 'bad-journal-site'
      site.public = op.site.public
    }
    if (op.site.url !== undefined) {
      if (typeof op.site.url !== 'string') return 'bad-journal-site-url'
      const url = op.site.url.trim().replace(/\/+$/, '')
      if (url && !SITE_URL_RE.test(url)) return 'bad-journal-site-url'
      site.url = url
    }
  }
  out.site = site
  return out
}

// Pure calendar check: no clocks, so it is the same on every peer.
function validDate (s) {
  const m = typeof s === 'string' && DATE_RE.exec(s)
  if (!m) return false
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  if (y < 1900 || y > 2200 || mo < 1 || mo > 12 || d < 1) return false
  const days = [31, (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  return d <= days[mo - 1]
}

async function getStats (view, path) {
  const s = (await getVal(view, keys.stats(path))) || {}
  return { count: s.count || 0, sum: s.sum || 0, comments: s.comments || 0 }
}

async function clearSignatures (view, path) {
  const prefix = keys.sigPrefix(path)
  const stale = []
  for await (const { key } of view.createReadStream({ gt: prefix, lt: prefix + '\xff' })) stale.push(key)
  for (const k of stale) await view.del(k)
}

async function isPublished (view, path) {
  if (!validPath(path)) return false
  const f = await getVal(view, keys.file(path))
  return !!(f && f.published)
}

function validPath (p) {
  return typeof p === 'string' && PATH_RE.test(p) && !p.includes('..')
}

function cleanName (n) {
  if (typeof n !== 'string') return ''
  return n.trim().slice(0, MAX_NAME)
}

function isObject (x) {
  return x !== null && typeof x === 'object' && !Array.isArray(x)
}

async function getVal (view, key) {
  const node = await view.get(key)
  return node ? node.value : null
}
