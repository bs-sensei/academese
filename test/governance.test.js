// Version 2 of the gate: editors, two-editor sign-off, takedowns, succession,
// the dead man's switch, seeders, profiles and review requests.
// Same zero-dependency stand-ins as protocol.test.js.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeApply, VERSION, signaturePathFor, keyPathFor } from '../lib/protocol.js'
import * as q from '../lib/queries.js'

class MemView {
  constructor () { this.m = new Map() }
  async get (k) { return this.m.has(k) ? { key: k, value: structuredClone(this.m.get(k)) } : null }
  async put (k, v) { this.m.set(k, structuredClone(v)) }
  async del (k) { this.m.delete(k) }
  async * createReadStream ({ gt, lt }) {
    for (const k of [...this.m.keys()].sort()) {
      if (k > gt && k < lt) yield { key: k, value: structuredClone(this.m.get(k)) }
    }
  }
}
class MemHost {
  constructor () { this.calls = [] }
  async addWriter (key, opts) { this.calls.push(['add', hex(key), opts]) }
  async removeWriter (key) { this.calls.push(['remove', hex(key)]) }
}
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('')
const keyBuf = (h) => Uint8Array.from(h.match(/../g), (x) => parseInt(x, 16))

const SAM = 'aa'.repeat(32) // administrator
const ED = 'e1'.repeat(32) // editor
const ED2 = 'e2'.repeat(32) // second editor
const PRIYA = 'a1'.repeat(32) // reviewer
const SEED = '5e'.repeat(32) // seeder
const MALLORY = 'ee'.repeat(32)
const D_SAM = 'd0'.repeat(32)
const D_ED = 'd1'.repeat(32)
const D_ED2 = 'd2'.repeat(32)
const H1 = '11'.repeat(32)
const H2 = '22'.repeat(32)
const DAY = 86400000
const PATH = '/manuals/paper.pdf'

function setup () {
  const view = new MemView()
  const host = new MemHost()
  const apply = makeApply()
  const log = []
  const run = async (from, op) => {
    log.push([from, op])
    await apply([{ value: { v: VERSION, ...op }, from: { key: keyBuf(from) } }], view, host)
  }
  const reject = async () => (await q.listRejects(view)).at(-1)
  const lastReason = async () => { const r = await reject(); return r ? r.reason : null }
  return { view, host, run, log, reject, lastReason }
}

// Sam alone, with a drive, and Priya as a reviewer.
async function shelf () {
  const s = setup()
  await s.run(SAM, { type: 'init', name: 'Sam', drive: D_SAM })
  await s.run(SAM, { type: 'add-writer', key: PRIYA, name: 'Priya' })
  return s
}
// ...plus two editors with their own drives.
async function withEditors () {
  const s = await shelf()
  await s.run(SAM, { type: 'add-editor', key: ED, name: 'Eve' })
  await s.run(ED, { type: 'register-drive', drive: D_ED })
  await s.run(SAM, { type: 'add-editor', key: ED2, name: 'Ed' })
  await s.run(ED2, { type: 'register-drive', drive: D_ED2 })
  return s
}
const rejects = async (view) => (await q.listRejects(view)).length

test('editors: the administrator adds and removes them; editors manage reviewers only', async () => {
  const s = await shelf()
  await s.run(PRIYA, { type: 'add-editor', key: ED, name: 'Eve' })
  assert.equal(await s.lastReason(), 'admin-only')

  await s.run(SAM, { type: 'add-editor', key: ED, name: 'Eve' }) // a new key
  assert.equal((await q.getMember(s.view, ED)).role, 'editor')
  assert.deepEqual(s.host.calls.at(-1), ['add', ED, { indexer: false }])
  const calls = s.host.calls.length
  await s.run(SAM, { type: 'add-editor', key: PRIYA }) // promote a reviewer, keeping her name
  assert.deepEqual(await q.getMember(s.view, PRIYA), { name: 'Priya', role: 'editor', active: true, indexer: false })
  assert.equal(s.host.calls.length, calls) // already a writer
  await s.run(SAM, { type: 'add-editor', key: ED })
  assert.equal(await s.lastReason(), 'already-editor')

  // An editor adds and removes reviewers, but not editors.
  await s.run(ED, { type: 'add-writer', key: MALLORY, name: 'Mal' })
  assert.equal((await q.getMember(s.view, MALLORY)).role, 'member')
  await s.run(ED, { type: 'remove-writer', key: PRIYA })
  assert.equal(await s.lastReason(), 'admin-only')
  await s.run(ED, { type: 'remove-writer', key: MALLORY })
  assert.equal((await q.getMember(s.view, MALLORY)).active, false)
  await s.run(ED, { type: 'add-editor', key: MALLORY, name: 'Mal' })
  assert.equal(await s.lastReason(), 'admin-only')

  await s.run(SAM, { type: 'remove-editor', key: PRIYA })
  assert.equal((await q.getMember(s.view, PRIYA)).role, 'member')
  // A reviewer can't add anyone.
  await s.run(PRIYA, { type: 'add-writer', key: MALLORY, name: 'Mal' })
  assert.equal(await s.lastReason(), 'editors-only')
})

test('drives: each editor registers one of their own; the first drive is the administrator’s', async () => {
  const s = await shelf()
  assert.equal(await q.getDriveOf(s.view, SAM), D_SAM)
  await s.run(PRIYA, { type: 'register-drive', drive: D_ED })
  assert.equal(await s.lastReason(), 'editors-only')
  await s.run(SAM, { type: 'add-editor', key: ED, name: 'Eve' })
  await s.run(ED, { type: 'register-drive', drive: D_SAM })
  assert.equal(await s.lastReason(), 'drive-taken')
  await s.run(ED, { type: 'register-drive', drive: D_ED })
  await s.run(ED, { type: 'register-drive', drive: D_ED2 })
  assert.equal(await s.lastReason(), 'drive-already-set')
  assert.deepEqual(await q.listDrives(s.view), [{ writer: SAM, drive: D_SAM }, { writer: ED, drive: D_ED }].sort((a, b) => a.drive.localeCompare(b.drive)))
})

test('sign-off: alone, the administrator publishes directly; with editors, the proposer plus one other', async () => {
  const s = await shelf()
  await s.run(SAM, { type: 'publish-file', path: '/manuals/solo.pdf', title: 'Solo', hash: H1, version: 3, drive: D_SAM })
  let f = await q.getFile(s.view, '/manuals/solo.pdf')
  assert.deepEqual([f.state, f.published, f.drive, f.version, f.hash, f.approvals], ['live', true, D_SAM, 3, H1, [SAM]])

  await s.run(SAM, { type: 'add-editor', key: ED, name: 'Eve' })
  await s.run(ED, { type: 'register-drive', drive: D_ED })
  // Editors publish only from their own drive.
  await s.run(ED, { type: 'publish-file', path: PATH, title: 'Paper', hash: H1, drive: D_SAM })
  assert.equal(await s.lastReason(), 'not-your-drive')
  await s.run(ED, { type: 'publish-file', path: PATH, title: 'Paper', hash: H1, version: 7, drive: D_ED })
  assert.equal(await q.getFile(s.view, PATH), null) // not on the shelf yet
  const p = await q.getPending(s.view, PATH)
  assert.deepEqual([p.proposer, p.approvals, p.required, p.drive], [ED, [ED], 2, D_ED])
  assert.deepEqual((await q.listPending(s.view)).map((x) => x.path), [PATH])

  // Members can't comment on it, and it's not in the archive.
  await s.run(PRIYA, { type: 'comment', path: PATH, id: 'c1', text: 'early' })
  assert.equal(await s.lastReason(), 'file-not-published')
  assert.ok(!(await q.listFiles(s.view)).some((x) => x.path === PATH))

  // The proposer can't approve twice; a reviewer can't approve; the hash must match.
  await s.run(ED, { type: 'approve', path: PATH, hash: H1 })
  assert.equal(await s.lastReason(), 'already-approved')
  await s.run(PRIYA, { type: 'approve', path: PATH, hash: H1 })
  assert.equal(await s.lastReason(), 'editors-only')
  await s.run(SAM, { type: 'approve', path: PATH, hash: H2 })
  assert.equal(await s.lastReason(), 'hash-mismatch')
  await s.run(SAM, { type: 'approve', path: PATH, hash: H1 })
  f = await q.getFile(s.view, PATH)
  assert.deepEqual([f.state, f.approvals, f.version, f.seq], ['live', [ED, SAM], 7, 2])
  assert.equal(await q.getPending(s.view, PATH), null)
  await s.run(PRIYA, { type: 'comment', path: PATH, id: 'c2', text: 'now' })
  assert.equal((await q.listComments(s.view, PATH)).length, 1)
})

test('sign-off: a new version waits for approval while the live one stays; any editor can turn it down', async () => {
  const s = await withEditors()
  await s.run(ED, { type: 'publish-file', path: PATH, title: 'Paper', hash: H1, drive: D_ED })
  await s.run(ED2, { type: 'approve', path: PATH, hash: H1 })
  await s.run(ED, { type: 'publish-file', path: PATH, title: 'Paper, revised', hash: H2, drive: D_ED })
  assert.equal((await q.getFile(s.view, PATH)).hash, H1) // still the approved one
  assert.equal((await q.getPending(s.view, PATH)).title, 'Paper, revised')
  // Another editor can't overwrite someone else's waiting proposal.
  await s.run(ED2, { type: 'publish-file', path: PATH, title: 'Mine', hash: H1, drive: D_ED2 })
  assert.equal(await s.lastReason(), 'pending-exists')
  await s.run(ED2, { type: 'withdraw', path: PATH })
  assert.equal(await q.getPending(s.view, PATH), null)
  assert.equal((await q.getFile(s.view, PATH)).title, 'Paper')
  // A proposer who stops being an editor can't have their proposal approved.
  await s.run(ED, { type: 'publish-file', path: '/manuals/two.pdf', title: 'Two', hash: H2, drive: D_ED })
  await s.run(SAM, { type: 'remove-editor', key: ED })
  await s.run(ED2, { type: 'approve', path: '/manuals/two.pdf', hash: H2 })
  assert.equal(await s.lastReason(), 'proposer-not-editor')
})

test('takedowns: any editor suspends, the administrator revokes; restoring needs the proposer and another editor, or the administrator', async () => {
  const s = await withEditors()
  await s.run(ED, { type: 'publish-file', path: PATH, title: 'Paper', hash: H1, drive: D_ED })
  await s.run(ED2, { type: 'approve', path: PATH, hash: H1 })

  await s.run(PRIYA, { type: 'suspend', path: PATH })
  assert.equal(await s.lastReason(), 'editors-only')
  await s.run(ED2, { type: 'suspend', path: PATH })
  let f = await q.getFile(s.view, PATH)
  assert.deepEqual([f.state, f.published, f.takenDownBy], ['suspended', false, ED2])
  await s.run(PRIYA, { type: 'rate', path: PATH, stars: 5 })
  assert.equal(await s.lastReason(), 'file-not-published')

  // Another editor alone can't bring it back, nor the proposer alone.
  await s.run(ED2, { type: 'restore', path: PATH })
  assert.equal((await q.getFile(s.view, PATH)).state, 'suspended')
  await s.run(ED, { type: 'restore', path: PATH })
  assert.equal((await q.getFile(s.view, PATH)).state, 'live') // proposer + ED2

  await s.run(ED, { type: 'revoke', path: PATH })
  assert.equal(await s.lastReason(), 'admin-only')
  await s.run(SAM, { type: 'revoke', path: PATH })
  f = await q.getFile(s.view, PATH)
  assert.deepEqual([f.state, f.published], ['revoked', false])
  await s.run(SAM, { type: 'restore', path: PATH }) // the administrator's override
  assert.equal((await q.getFile(s.view, PATH)).state, 'live')

  // Version 1's unpublish is a revoke.
  await s.run(SAM, { type: 'unpublish-file', path: PATH })
  assert.equal((await q.getFile(s.view, PATH)).state, 'revoked')
  // Without the proposer, editors can't restore; only the administrator.
  await s.run(SAM, { type: 'remove-editor', key: ED })
  await s.run(ED2, { type: 'restore', path: PATH })
  await s.run(SAM, { type: 'add-editor', key: PRIYA })
  await s.run(PRIYA, { type: 'restore', path: PATH })
  assert.equal((await q.getFile(s.view, PATH)).state, 'revoked')
})

test('succession: one administrator at a time, handed to an editor; the old one stays an editor', async () => {
  const s = await withEditors()
  await s.run(SAM, { type: 'set-succession', successor: PRIYA })
  assert.equal(await s.lastReason(), 'successor-not-editor')
  await s.run(SAM, { type: 'set-succession', successor: null, deadman: true })
  assert.equal(await s.lastReason(), 'deadman-needs-successor')
  await s.run(SAM, { type: 'set-succession', successor: ED, deadman: true, days: 3 })
  assert.equal(await s.lastReason(), 'bad-days')
  await s.run(SAM, { type: 'set-succession', successor: ED, deadman: true, days: 30 })
  assert.deepEqual(await q.getSuccession(s.view), { successor: ED, deadman: true, days: 30 })
  await s.run(ED, { type: 'transfer-admin', to: ED })
  assert.equal(await s.lastReason(), 'admin-only')

  await s.run(SAM, { type: 'transfer-admin', to: ED2 })
  assert.equal(await q.getAdmin(s.view), ED2)
  assert.equal((await q.getMember(s.view, SAM)).role, 'editor')
  assert.equal((await q.getMember(s.view, ED2)).role, 'admin')
  assert.deepEqual(await q.getSuccession(s.view), { successor: null, deadman: false, days: 60 })
  assert.deepEqual(await q.getHandover(s.view), { from: SAM, to: ED2, reason: 'handover' })
  // The old administrator can't do administrator things any more.
  await s.run(SAM, { type: 'revoke', path: PATH })
  assert.equal(await s.lastReason(), 'admin-only')
  // Removing the successor clears the choice.
  await s.run(ED2, { type: 'set-succession', successor: SAM })
  await s.run(ED2, { type: 'remove-editor', key: SAM })
  assert.equal((await q.getSuccession(s.view)).successor, null)
})

test('dead man’s switch: the seeder’s clock hands over after the waiting period, never early', async () => {
  const s = await withEditors()
  await s.run(SAM, { type: 'add-seeder', key: SEED, name: 'VPS' })
  assert.deepEqual(s.host.calls.at(-1), ['add', SEED, { indexer: true }])
  // Seeders vouch for the time and nothing else.
  await s.run(SEED, { type: 'comment', path: PATH, id: 'x', text: 'hi' })
  assert.equal(await s.lastReason(), 'seeder-only')
  await s.run(ED, { type: 'witness', ts: Date.now() })
  assert.equal(await s.lastReason(), 'seeders-only')

  await s.run(SAM, { type: 'set-succession', successor: ED, deadman: true, days: 30 })
  const t0 = Date.UTC(2027, 0, 1)
  const witnessDaily = async (from, to) => { for (let d = from; d <= to; d++) await s.run(SEED, { type: 'witness', ts: t0 + d * DAY }) }
  await witnessDaily(0, 20)
  await s.run(SAM, { type: 'checkin', ts: t0 + 20 * DAY })
  await witnessDaily(21, 50)
  assert.equal(await q.getAdmin(s.view), SAM) // seen on day 21: 29 days so far
  await witnessDaily(51, 51)
  assert.equal(await q.getAdmin(s.view), ED) // day 51: 30 days since
  assert.equal((await q.getHandover(s.view)).reason, 'dead-man')
  assert.equal((await q.getMember(s.view, SAM)).role, 'editor')
})

test('dead man’s switch: a seeder that was offline, or whose clock jumps, can’t make the administrator look absent', async () => {
  const s = await withEditors()
  await s.run(SAM, { type: 'add-seeder', key: SEED, name: 'VPS' })
  await s.run(SAM, { type: 'set-succession', successor: ED, deadman: true, days: 30 })
  const t0 = Date.UTC(2027, 0, 1)
  await s.run(SEED, { type: 'witness', ts: t0 })
  // Seeder offline for 40 days; the administrator checks in meanwhile.
  await s.run(SAM, { type: 'checkin', ts: t0 + 10 * DAY })
  await s.run(SEED, { type: 'witness', ts: t0 + 40 * DAY })
  assert.equal(await q.getAdmin(s.view), SAM)
  // Its clock moves at most 2 days per entry, so it catches up gradually:
  // that can only delay the switch, never trigger it early.
  assert.equal((await q.getDms(s.view)).lastWitness, t0 + 2 * DAY)
  await s.run(SEED, { type: 'witness', ts: t0 + 140 * DAY })
  assert.equal((await q.getDms(s.view)).lastWitness, t0 + 4 * DAY)
  await s.run(SEED, { type: 'witness', ts: t0 + DAY }) // and never goes back
  assert.equal((await q.getDms(s.view)).lastWitness, t0 + 4 * DAY)
  assert.equal((await q.getDms(s.view)).adminSeen, t0 + 2 * DAY)
  assert.equal(await q.getAdmin(s.view), SAM)
  // Off unless turned on.
  await s.run(SAM, { type: 'set-succession', successor: ED, deadman: false, days: 30 })
  for (let d = 6; d < 120; d += 2) await s.run(SEED, { type: 'witness', ts: t0 + d * DAY })
  assert.equal(await q.getAdmin(s.view), SAM)
})

test('indexers: the administrator chooses which editors and seeders help confirm the log', async () => {
  const s = await withEditors()
  await s.run(SAM, { type: 'set-indexer', key: PRIYA, on: true })
  assert.equal(await s.lastReason(), 'not-editor-or-seeder')
  await s.run(ED, { type: 'set-indexer', key: ED, on: true })
  assert.equal(await s.lastReason(), 'admin-only')
  await s.run(SAM, { type: 'set-indexer', key: ED, on: true })
  assert.deepEqual(s.host.calls.at(-1), ['add', ED, { indexer: true }])
  assert.equal((await q.getMember(s.view, ED)).indexer, true)
  await s.run(SAM, { type: 'set-indexer', key: ED, on: false })
  assert.deepEqual(s.host.calls.slice(-2), [['remove', ED], ['add', ED, { indexer: false }]])
  assert.equal((await q.getMember(s.view, ED)).indexer, false)
})

test('profiles: each person sets their own public key; private keys are refused', async () => {
  const s = await shelf()
  const KEY = '-----BEGIN PGP PUBLIC KEY BLOCK-----\nxyz\n-----END PGP PUBLIC KEY BLOCK-----\n'
  const FPR = 'C0416C1B111B0DFC7A0195779AF5816ACEF6715F'
  await s.run(PRIYA, { type: 'set-profile', key: KEY, fingerprint: FPR.toLowerCase(), name: 'Priya Patel', email: 'priya@example.org' })
  assert.deepEqual(await q.getProfile(s.view, PRIYA), { fingerprint: FPR, key: KEY, name: 'Priya Patel', email: 'priya@example.org' })
  await s.run(PRIYA, { type: 'set-profile', key: '-----BEGIN PGP PRIVATE KEY BLOCK-----\n', fingerprint: FPR })
  assert.equal(await s.lastReason(), 'bad-public-key')
  await s.run(PRIYA, { type: 'set-profile', key: KEY + 'PRIVATE KEY', fingerprint: FPR })
  assert.equal(await s.lastReason(), 'bad-public-key')
  await s.run(PRIYA, { type: 'set-profile', key: 'x'.repeat(40000), fingerprint: FPR })
  assert.equal(await s.lastReason(), 'bad-public-key')
  await s.run(MALLORY, { type: 'set-profile', key: KEY, fingerprint: FPR })
  assert.equal(await s.lastReason(), 'not-a-member')
  assert.equal((await q.listProfiles(s.view)).length, 1)
  await s.run(PRIYA, { type: 'set-profile', key: '' })
  assert.equal(await q.getProfile(s.view, PRIYA), null)
})

test('signatures: labelled by role, stored in the adding editor’s drive, removable by them or the administrator', async () => {
  const s = await withEditors()
  await s.run(ED, { type: 'publish-file', path: PATH, title: 'Paper', hash: H1, drive: D_ED })
  await s.run(ED2, { type: 'approve', path: PATH, hash: H1 })
  const FPR = '8DAD1C71EA53CFC658FBB04EDDED893ACCA90C13'
  const sig = (role) => ({ type: 'add-signature', path: PATH, fingerprint: FPR, signature: signaturePathFor(PATH, FPR), key: keyPathFor(FPR), signer: 'Marcus Hale', source: { kind: 'file', ref: 'm.asc' }, role })
  await s.run(PRIYA, sig('reviewer'))
  assert.equal(await s.lastReason(), 'editors-only')
  await s.run(ED, sig('referee'))
  assert.equal(await s.lastReason(), 'bad-role')
  await s.run(ED, sig('reviewer'))
  const [stored] = (await q.getFile(s.view, PATH)).signatures
  assert.deepEqual([stored.role, stored.drive, stored.addedBy], ['reviewer', D_ED, ED])
  await s.run(ED2, { type: 'remove-signature', path: PATH, fingerprint: FPR })
  assert.equal(await s.lastReason(), 'admin-only')
  await s.run(ED, { type: 'remove-signature', path: PATH, fingerprint: FPR })
  assert.equal((await q.getFile(s.view, PATH)).signatures.length, 0)
})

test('review requests: editors record who they asked; reviews are closed when done', async () => {
  const s = await withEditors()
  await s.run(PRIYA, { type: 'review-request', reviewer: PRIYA, title: 'x' })
  assert.equal(await s.lastReason(), 'editors-only')
  await s.run(ED, { type: 'review-request', reviewer: MALLORY, title: 'Paper' })
  assert.equal(await s.lastReason(), 'not-a-member')
  await s.run(ED, { type: 'review-request', reviewer: PRIYA, title: 'Paper', ts: 5 })
  let [r] = await q.listRequests(s.view)
  assert.deepEqual([r.id, r.reviewer, r.by, r.title, r.open], [1, PRIYA, ED, 'Paper', true])
  await s.run(ED2, { type: 'review-request-close', id: 1, outcome: 'declined' })
  ;[r] = await q.listRequests(s.view)
  assert.deepEqual([r.open, r.outcome], [false, 'declined'])
})

test('version 2: old version 1 operations still work, and replaying the log gives the same view', async () => {
  const s = await withEditors()
  // A version 1 publish from the administrator: their original drive, no pin.
  await s.run(SAM, { type: 'publish-file', path: '/manuals/old.pdf', title: 'Old', v: 1 })
  // ...goes through sign-off like anything else now that there are editors.
  await s.run(ED, { type: 'approve', path: '/manuals/old.pdf', hash: undefined })
  await s.run(SAM, { type: 'add-seeder', key: SEED })
  await s.run(SAM, { type: 'set-succession', successor: ED, deadman: true, days: 7 })
  for (let d = 0; d < 9; d++) await s.run(SEED, { type: 'witness', ts: 1e12 + d * DAY })
  assert.equal(await q.getAdmin(s.view), ED)

  const replay = setup()
  for (const [from, op] of s.log) await replay.run(from, op)
  assert.deepEqual([...replay.view.m.entries()].sort(), [...s.view.m.entries()].sort())
  assert.equal(await rejects(s.view), await rejects(replay.view))
})
