// Unit tests for the gated reducer. These use an in-memory stand-in for the
// Hyperbee view and the Autobase host, so they run with zero dependencies.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeApply, VERSION } from '../lib/protocol.js'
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
  constructor () { this.added = []; this.removed = [] }
  async addWriter (key, opts) { this.added.push({ key, opts }) }
  async removeWriter (key) { this.removed.push(key) }
}

const ADMIN = 'aa'.repeat(32)
const ALICE = 'a1'.repeat(32)
const BOB = 'b0'.repeat(32)
const MALLORY = 'ee'.repeat(32)
const DRIVE = 'dd'.repeat(32)
const keyBuf = (hex) => Uint8Array.from(hex.match(/../g), (h) => parseInt(h, 16))

function setup () {
  const view = new MemView()
  const host = new MemHost()
  const apply = makeApply()
  // Feed one op at a time "signed" by `from`.
  const run = (from, op) => apply([{ value: { v: VERSION, ...op }, from: { key: keyBuf(from) } }], view, host)
  return { view, host, run, apply }
}

async function bootstrapped () {
  const s = setup()
  await s.run(ADMIN, { type: 'init', name: 'me', drive: DRIVE })
  await s.run(ADMIN, { type: 'add-writer', key: ALICE, name: 'alice' })
  await s.run(ADMIN, { type: 'add-writer', key: BOB, name: 'bob' })
  await s.run(ADMIN, { type: 'publish-file', path: '/manuals/dishwasher.pdf', title: 'Dishwasher' })
  return s
}

const lastReject = async (view) => (await q.listRejects(view)).at(-1)

test('first init defines the admin; second init is refused', async () => {
  const { view, run } = setup()
  await run(ADMIN, { type: 'init', drive: DRIVE })
  assert.equal(await q.getAdmin(view), ADMIN)
  assert.equal(await q.getDriveKey(view), DRIVE)
  await run(ALICE, { type: 'init' })
  assert.equal(await q.getAdmin(view), ADMIN)
  assert.equal((await lastReject(view)).reason, 'already-initialized')
})

test('only the admin can add writers, and they are added as non-indexers', async () => {
  const { view, host, run } = await bootstrapped()
  assert.equal(host.added.length, 2)
  assert.deepEqual(host.added[0].opts, { indexer: false })

  await run(ALICE, { type: 'add-writer', key: MALLORY, name: 'mallory' })
  assert.equal((await lastReject(view)).reason, 'editors-only')
  assert.equal(host.added.length, 2)
  assert.equal(await q.getMember(view, MALLORY), null)
})

test('non-members are refused even if they somehow get a block linearized', async () => {
  const { view, run } = await bootstrapped()
  await run(MALLORY, { type: 'comment', path: '/manuals/dishwasher.pdf', id: 'x', text: 'spam' })
  assert.equal((await lastReject(view)).reason, 'not-a-member')
  assert.equal((await q.listComments(view, '/manuals/dishwasher.pdf')).length, 0)
})

test('members cannot publish files; comments on unpublished files are refused', async () => {
  const { view, run } = await bootstrapped()
  await run(ALICE, { type: 'publish-file', path: '/manuals/sneaky.exe' })
  assert.equal((await lastReject(view)).reason, 'editors-only')
  await run(ALICE, { type: 'comment', path: '/manuals/sneaky.exe', id: 'c1', text: 'hi' })
  assert.equal((await lastReject(view)).reason, 'file-not-published')
  assert.equal((await q.listFiles(view)).length, 1)
})

test('comment author comes from the signer, not the payload', async () => {
  const { view, run } = await bootstrapped()
  await run(ALICE, {
    type: 'comment', path: '/manuals/dishwasher.pdf', id: 'c1', text: '  Page 4 is wrong  ', author: ADMIN, authorName: 'admin'
  })
  const [c] = await q.listComments(view, '/manuals/dishwasher.pdf')
  assert.equal(c.author, ALICE)
  assert.equal(c.authorName, 'alice')
  assert.equal(c.text, 'Page 4 is wrong')
})

test('comment validation: duplicate ids, empty/oversized text, bad paths', async () => {
  const { view, run } = await bootstrapped()
  const path = '/manuals/dishwasher.pdf'
  await run(ALICE, { type: 'comment', path, id: 'c1', text: 'ok' })
  await run(ALICE, { type: 'comment', path, id: 'c1', text: 'again' })
  assert.equal((await lastReject(view)).reason, 'duplicate-id')
  await run(BOB, { type: 'comment', path, id: 'c1', text: 'same id, different author is fine' })
  await run(ALICE, { type: 'comment', path, id: 'c2', text: '   ' })
  assert.equal((await lastReject(view)).reason, 'bad-text')
  await run(ALICE, { type: 'comment', path, id: 'c3', text: 'x'.repeat(2001) })
  assert.equal((await lastReject(view)).reason, 'bad-text')
  await run(ALICE, { type: 'comment', path: '/manuals/../etc', id: 'c4', text: 'x' })
  assert.equal((await lastReject(view)).reason, 'file-not-published')
  await run(ALICE, { type: 'comment', path, id: 'bad id!', text: 'x' })
  assert.equal((await lastReject(view)).reason, 'bad-id')
  assert.equal((await q.listComments(view, path)).length, 2)
})

test('comments for a path do not leak into a path sharing its prefix', async () => {
  const { view, run } = await bootstrapped()
  await run(ADMIN, { type: 'publish-file', path: '/manuals/dishwasher.pdf2' })
  await run(ALICE, { type: 'comment', path: '/manuals/dishwasher.pdf', id: 'a', text: 'one' })
  await run(ALICE, { type: 'comment', path: '/manuals/dishwasher.pdf2', id: 'b', text: 'two' })
  assert.deepEqual((await q.listComments(view, '/manuals/dishwasher.pdf')).map((c) => c.text), ['one'])
})

test('hiding: authors hide their own, admin hides anyone, others cannot', async () => {
  const { view, run } = await bootstrapped()
  const path = '/manuals/dishwasher.pdf'
  await run(ALICE, { type: 'comment', path, id: 'c1', text: 'mine' })
  await run(ALICE, { type: 'comment', path, id: 'c2', text: 'also mine' })

  await run(BOB, { type: 'hide-comment', author: ALICE, id: 'c1' })
  assert.equal((await lastReject(view)).reason, 'not-author-or-admin')

  await run(ALICE, { type: 'hide-comment', author: ALICE, id: 'c1' })
  await run(ADMIN, { type: 'hide-comment', author: ALICE, id: 'c2' })
  assert.equal((await q.listComments(view, path)).length, 0)
  const all = await q.listComments(view, path, { includeHidden: true })
  assert.deepEqual(all.map((c) => c.hiddenBy), [ALICE, ADMIN])
})

test('ratings: 1-5 integers, one per member, re-rating replaces', async () => {
  const { view, run } = await bootstrapped()
  const path = '/manuals/dishwasher.pdf'
  await run(ALICE, { type: 'rate', path, stars: 4 })
  await run(ALICE, { type: 'rate', path, stars: 2 })
  await run(BOB, { type: 'rate', path, stars: 5 })
  await run(BOB, { type: 'rate', path, stars: 6 })
  assert.equal((await lastReject(view)).reason, 'bad-stars')
  await run(BOB, { type: 'rate', path, stars: 3.5 })
  assert.equal((await lastReject(view)).reason, 'bad-stars')
  const [f] = await q.listFiles(view)
  assert.equal(f.ratings, 2)
  assert.equal(f.average, 3.5)
})

test('removed members lose write access in the view; admin cannot be removed', async () => {
  const { view, host, run } = await bootstrapped()
  await run(ADMIN, { type: 'remove-writer', key: ALICE })
  assert.equal(host.removed.length, 1)
  await run(ALICE, { type: 'rate', path: '/manuals/dishwasher.pdf', stars: 1 })
  assert.equal((await lastReject(view)).reason, 'not-a-member')
  await run(ADMIN, { type: 'remove-writer', key: ADMIN })
  assert.equal((await lastReject(view)).reason, 'is-admin')
  // Re-adding reactivates the same identity.
  await run(ADMIN, { type: 'add-writer', key: ALICE, name: 'alice again' })
  assert.equal((await q.getMember(view, ALICE)).active, true)
})

test('unpublishing freezes new activity but keeps history', async () => {
  const { view, run } = await bootstrapped()
  const path = '/manuals/dishwasher.pdf'
  await run(ALICE, { type: 'comment', path, id: 'c1', text: 'before' })
  await run(ADMIN, { type: 'unpublish-file', path })
  await run(ALICE, { type: 'comment', path, id: 'c2', text: 'after' })
  assert.equal((await lastReject(view)).reason, 'file-not-published')
  assert.equal((await q.listFiles(view)).length, 0)
  assert.equal((await q.listComments(view, path)).length, 1)
})

test('garbage payloads are rejected without throwing; acks are ignored', async () => {
  const { view, apply } = await bootstrapped()
  const from = { key: keyBuf(ALICE) }
  await apply([
    { value: null, from },
    { value: 'hello', from },
    { value: [1, 2], from },
    { value: { v: 99, type: 'comment' }, from },
    { value: { v: VERSION, type: 'nuke' }, from }
  ], view, new MemHost())
  const reasons = (await q.listRejects(view)).map((r) => r.reason)
  assert.deepEqual(reasons, ['malformed', 'malformed', 'malformed', 'unknown-type'])
})

test('determinism: replaying the same log yields an identical view', async () => {
  const ops = [
    [ADMIN, { type: 'init', drive: DRIVE }],
    [ADMIN, { type: 'add-writer', key: ALICE, name: 'alice' }],
    [ADMIN, { type: 'publish-file', path: '/m/a.pdf' }],
    [ALICE, { type: 'comment', path: '/m/a.pdf', id: '1', text: 'x', ts: 5 }],
    [ALICE, { type: 'rate', path: '/m/a.pdf', stars: 3 }],
    [MALLORY, { type: 'rate', path: '/m/a.pdf', stars: 1 }]
  ]
  const a = setup()
  const b = setup()
  for (const [from, op] of ops) await a.run(from, op)
  for (const [from, op] of ops) await b.run(from, op)
  assert.deepEqual([...a.view.m.entries()].sort(), [...b.view.m.entries()].sort())
})

test('publish metadata: submitter, date and preview are validated', async () => {
  const { view, run } = await bootstrapped()
  await run(ADMIN, {
    type: 'publish-file', path: '/manuals/saw.pdf', title: ' Table saw ',
    submittedBy: ' Priya ', submittedAt: '2024-02-29', preview: '/previews/manuals/saw.pdf.webp'
  })
  const f = await q.getFile(view, '/manuals/saw.pdf')
  assert.equal(f.title, 'Table saw')
  assert.equal(f.submittedBy, 'Priya')
  assert.equal(f.year, 2024)
  assert.equal(f.preview, '/previews/manuals/saw.pdf.webp')

  for (const [field, value, reason] of [
    ['submittedAt', '2023-02-29', 'bad-date'],
    ['submittedAt', '2024-13-01', 'bad-date'],
    ['submittedAt', 'last tuesday', 'bad-date'],
    ['submittedBy', 42, 'bad-submitter'],
    ['preview', '/manuals/other.pdf', 'bad-preview'],
    ['preview', '/previews/../x', 'bad-preview']
  ]) {
    await run(ADMIN, { type: 'publish-file', path: '/manuals/x.pdf', [field]: value })
    assert.equal((await lastReject(view)).reason, reason, `${field}=${value}`)
  }
  assert.equal(await q.getFile(view, '/manuals/x.pdf'), null)
})

test('update-file: admin edits details, members cannot, publication order is kept', async () => {
  const { view, run } = await bootstrapped()
  const path = '/manuals/dishwasher.pdf'
  const before = await q.getFile(view, path)
  await run(ALICE, { type: 'update-file', path, title: 'Mine now' })
  assert.equal((await lastReject(view)).reason, 'editors-only')
  await run(ADMIN, { type: 'update-file', path, submittedBy: 'Marcus', submittedAt: '2021-06-01' })
  const after = await q.getFile(view, path)
  assert.equal(after.title, 'Dishwasher') // untouched fields are kept
  assert.equal(after.submittedBy, 'Marcus')
  assert.equal(after.year, 2021)
  assert.equal(after.seq, before.seq)
  await run(ADMIN, { type: 'update-file', path: '/manuals/nope.pdf', title: 'x' })
  assert.equal((await lastReject(view)).reason, 'no-such-file')
  // Re-publishing the same path doesn't change its place in publication order.
  await run(ADMIN, { type: 'publish-file', path: '/manuals/second.pdf' })
  await run(ADMIN, { type: 'publish-file', path, title: 'Dishwasher v2' })
  assert.equal((await q.getFile(view, path)).seq, before.seq)
  assert.equal((await q.getFile(view, '/manuals/second.pdf')).seq, before.seq + 1)
})

test('comment counts are maintained by the gate, including hides', async () => {
  const { view, run } = await bootstrapped()
  const path = '/manuals/dishwasher.pdf'
  await run(ALICE, { type: 'comment', path, id: 'a', text: 'one' })
  await run(BOB, { type: 'comment', path, id: 'b', text: 'two' })
  await run(BOB, { type: 'comment', path, id: 'c', text: 'three' })
  assert.equal((await q.getFile(view, path)).comments, 3)
  await run(BOB, { type: 'hide-comment', author: BOB, id: 'c' })
  await run(BOB, { type: 'hide-comment', author: BOB, id: 'c' }) // already hidden: no double count
  assert.equal((await q.getFile(view, path)).comments, 2)
  await run(ALICE, { type: 'rate', path, stars: 5 })
  const [f] = await q.listFiles(view)
  assert.deepEqual([f.comments, f.ratings, f.average], [2, 1, 5])
})

const PRIYA_FPR = 'C0416C1B111B0DFC7A0195779AF5816ACEF6715F'
const sigOp = (path, fpr, extra = {}) => ({
  type: 'add-signature', path, fingerprint: fpr,
  signature: `/signatures${path}/${fpr.toUpperCase()}.asc`, key: `/keys/${fpr.toUpperCase()}.asc`,
  signer: 'Priya Patel', email: 'priya@example.org', source: { kind: 'vks', ref: 'https://keys.openpgp.org' }, created: 1773500000,
  ...extra
})

test('signatures: owner adds and removes them; members cannot; fields are checked', async () => {
  const { view, run } = await bootstrapped()
  const path = '/manuals/dishwasher.pdf'
  await run(ADMIN, sigOp(path, PRIYA_FPR.toLowerCase())) // fingerprints are normalized to upper case
  let f = await q.getFile(view, path)
  assert.equal(f.signatures.length, 1)
  assert.deepEqual([f.signatures[0].fingerprint, f.signatures[0].signer, f.signatures[0].source.kind], [PRIYA_FPR, 'Priya Patel', 'vks'])

  await run(ALICE, sigOp(path, 'A'.repeat(40)))
  assert.equal((await lastReject(view)).reason, 'editors-only')

  for (const [extra, reason] of [
    [{ fingerprint: 'XYZ' }, 'bad-fingerprint'],
    [{ fingerprint: 'AB'.repeat(16) }, 'bad-fingerprint'], // a 32-character key ID is not a fingerprint
    [{ signature: '/manuals/dishwasher.pdf' }, 'bad-signature-path'],
    [{ key: '/keys/someone-else.asc' }, 'bad-signature-path'],
    [{ signer: '   ' }, 'bad-signer'],
    [{ email: 'not an email' }, 'bad-email'],
    [{ source: { kind: 'carrier-pigeon', ref: 'x' } }, 'bad-source'],
    [{ created: -5 }, 'bad-created']
  ]) {
    await run(ADMIN, sigOp(path, 'B'.repeat(40), extra))
    assert.equal((await lastReject(view)).reason, reason, JSON.stringify(extra))
  }
  await run(ADMIN, sigOp('/manuals/nope.pdf', 'B'.repeat(40)))
  assert.equal((await lastReject(view)).reason, 'no-such-file')

  // v6 (64-digit) fingerprints are accepted too.
  await run(ADMIN, sigOp(path, 'C'.repeat(64), { signer: 'Future Key' }))
  assert.equal((await q.getFile(view, path)).signatures.length, 2)

  await run(ALICE, { type: 'remove-signature', path, fingerprint: PRIYA_FPR })
  assert.equal((await lastReject(view)).reason, 'editors-only')
  await run(ADMIN, { type: 'remove-signature', path, fingerprint: PRIYA_FPR.toLowerCase() })
  f = await q.getFile(view, path)
  assert.deepEqual(f.signatures.map((s) => s.signer), ['Future Key'])
  await run(ADMIN, { type: 'remove-signature', path, fingerprint: PRIYA_FPR })
  assert.equal((await lastReject(view)).reason, 'no-such-signature')
})

test('signatures: listed per file without leaking into a path that shares a prefix', async () => {
  const { view, run } = await bootstrapped()
  await run(ADMIN, { type: 'publish-file', path: '/manuals/dishwasher.pdf2' })
  await run(ADMIN, sigOp('/manuals/dishwasher.pdf', PRIYA_FPR))
  await run(ADMIN, sigOp('/manuals/dishwasher.pdf2', 'D'.repeat(40), { signer: 'Other' }))
  const files = Object.fromEntries((await q.listFiles(view)).map((f) => [f.path, f.signatures.map((s) => s.signer)]))
  assert.deepEqual(files['/manuals/dishwasher.pdf'], ['Priya Patel'])
  assert.deepEqual(files['/manuals/dishwasher.pdf2'], ['Other'])
})

test('republishing a path records the new size and drops its old signatures', async () => {
  const { view, run } = await bootstrapped()
  const path = '/manuals/dishwasher.pdf'
  await run(ADMIN, sigOp(path, PRIYA_FPR))
  await run(ADMIN, { type: 'update-file', path, title: 'Renamed' }) // details only: signatures stay
  assert.equal((await q.getFile(view, path)).signatures.length, 1)
  await run(ADMIN, { type: 'publish-file', path, title: 'Dishwasher, new scan', size: 1867 })
  const f = await q.getFile(view, path)
  assert.equal(f.signatures.length, 0)
  assert.equal(f.size, 1867)
  await run(ADMIN, { type: 'publish-file', path: '/manuals/x.pdf', size: -1 })
  assert.equal((await lastReject(view)).reason, 'bad-size')
})

test('bibtex is stored with the file details, bounded in size, and can be cleared', async () => {
  const { view, run } = await bootstrapped()
  const path = '/manuals/dishwasher.pdf'
  await run(ADMIN, { type: 'update-file', path, bibtex: '@manual{a,\n  title = {A}\n}\n' })
  assert.match((await q.getFile(view, path)).bibtex, /^@manual\{a,/)
  await run(ADMIN, { type: 'update-file', path, title: 'Renamed' }) // other edits keep it
  assert.match((await q.getFile(view, path)).bibtex, /^@manual\{a,/)
  await run(ADMIN, { type: 'update-file', path, bibtex: 'x'.repeat(16 * 1024 + 1) })
  assert.equal((await lastReject(view)).reason, 'bad-bibtex')
  await run(ADMIN, { type: 'update-file', path, bibtex: 42 })
  assert.equal((await lastReject(view)).reason, 'bad-bibtex')
  await run(ALICE, { type: 'update-file', path, bibtex: '' })
  assert.equal((await lastReject(view)).reason, 'editors-only')
  await run(ADMIN, { type: 'update-file', path, bibtex: '' })
  assert.equal((await q.getFile(view, path)).bibtex, '')
})
