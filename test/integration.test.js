// End-to-end: three real peers (admin, alice, bob) replicating in-process.
// Skips itself until `npm install` has been run.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

let ReviewApp = null
try {
  ({ ReviewApp } = await import('../lib/app.js'))
} catch {}

const skip = ReviewApp ? false : 'dependencies not installed (run npm install)'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function eventually (apps, fn, label, timeout = 15000) {
  const start = Date.now()
  while (true) {
    await Promise.all(apps.map((a) => a.base.update()))
    if (await fn()) return
    if (Date.now() - start > timeout) throw new Error('timed out waiting for: ' + label)
    await sleep(50)
  }
}

function connect (a, b) {
  const s1 = a.store.replicate(true)
  const s2 = b.store.replicate(false)
  s1.pipe(s2).pipe(s1)
}

test('admin gates membership and files; members comment and rate', { skip, timeout: 60000 }, async (t) => {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'manual-reviews-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))

  const admin = await new ReviewApp(path.join(tmp, 'admin'), { name: 'owner', swarm: false }).ready()
  const alice = await new ReviewApp(path.join(tmp, 'alice'), { bootstrap: admin.key, swarm: false }).ready()
  const bob = await new ReviewApp(path.join(tmp, 'bob'), { bootstrap: admin.key, swarm: false }).ready()
  const all = [admin, alice, bob]
  t.after(() => Promise.all(all.map((a) => a.close())))

  connect(admin, alice)
  connect(admin, bob)
  connect(alice, bob)

  assert.equal(await admin.isAdmin(), true)
  assert.equal(alice.writable, false)
  await assert.rejects(alice.comment('/manuals/x.pdf', 'hi'), /Not a writer/)

  // Out of band (e.g. email), alice and bob send their writer keys; admin adds them.
  await admin.addMember(alice.writerKey, 'alice')
  await admin.addMember(bob.writerKey, 'bob')
  await eventually(all, () => alice.writable && bob.writable, 'alice and bob writable')

  // Reviewers (members who aren't editors) cannot publish into the catalog.
  await alice.append({ type: 'publish-file', path: '/manuals/sneaky.exe' })
  await eventually(all, async () => (await admin.rejects()).some((r) => r.reason === 'editors-only'), 'reject recorded')
  assert.equal((await admin.files()).length, 0)

  // Admin publishes a real file into the Hyperdrive and the catalog.
  const src = path.join(tmp, 'dishwasher.pdf')
  await fs.writeFile(src, 'fake pdf bytes')
  const p = await admin.publishData('dishwasher.pdf', await fs.readFile(src), { title: 'Dishwasher' })
  assert.equal(p, '/manuals/dishwasher.pdf')
  await eventually(all, async () => (await alice.files()).length === 1, 'alice sees file')

  // Alice fetches the bytes from the admin's drive: the version the gate
  // pinned, checked against its SHA-256. Reviewers have no drive of their own.
  const copy = await alice.readFile(p, { timeout: 15000 })
  assert.equal(Buffer.from(copy).toString('utf8'), 'fake pdf bytes')
  assert.equal(alice.drive, null)
  assert.equal((await alice.file(p)).hash, (await admin.file(p)).hash)

  // Comments and ratings converge on every peer.
  const cid = await alice.comment(p, 'Step 3 is missing a screw size')
  await bob.rate(p, 5)
  await alice.rate(p, 3)
  await eventually(all, async () => {
    for (const a of all) {
      const [f] = await a.files()
      if (!f || f.ratings !== 2 || (await a.comments(p)).length !== 1) return false
    }
    return true
  }, 'all peers converge')
  const [c] = await bob.comments(p)
  assert.equal(c.author, alice.writerKey)
  assert.equal((await bob.files())[0].average, 4)

  // Bob cannot hide alice's comment; the admin can.
  await bob.hideComment(alice.writerKey, cid)
  await admin.hideComment(alice.writerKey, cid)
  await eventually(all, async () => (await bob.comments(p)).length === 0, 'comment hidden')
  const [hidden] = await bob.comments(p, { includeHidden: true })
  assert.equal(hidden.hiddenBy, admin.writerKey)

  // Revocation.
  await admin.removeMember(bob.writerKey)
  await eventually(all, () => !bob.writable, 'bob no longer writable')
  assert.equal((await alice.members()).find((m) => m.key === bob.writerKey).active, false)
})

test('one app, several real shelves: create two, follow a friend’s, reopen them all', { skip, timeout: 60000 }, async (t) => {
  const { createShelfHost } = await import('../lib/shelves.js')
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'manual-reviews-'))
  t.after(() => fs.rm(tmp, { recursive: true, force: true }))
  const cfgFile = path.join(tmp, 'me.json')
  const opened = []
  const boot = () => createShelfHost({
    readConfig: () => fs.readFile(cfgFile, 'utf8').then(JSON.parse),
    writeConfig: (cfg) => fs.writeFile(cfgFile, JSON.stringify(cfg)),
    openShelf: async ({ bootstrap, name, dir }) => {
      const app = await new ReviewApp(path.join(tmp, 'me', dir), { bootstrap, name, swarm: false }).ready()
      opened.push(app)
      return app
    }
  })
  const json = (body) => ({ method: 'POST', path: '/api/shelves', headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify(body)), text: () => JSON.stringify(body), params: new URLSearchParams() })

  // A friend's shelf, in its own storage, that "me" follows.
  const friend = await new ReviewApp(path.join(tmp, 'friend'), { name: 'Rosa', swarm: false }).ready()
  t.after(() => friend.close())

  let host = boot()
  const a = (await host.handle(json({ mode: 'create', name: 'Sam' }))).json.id
  const b = (await host.handle(json({ mode: 'create', name: 'Sam' }))).json.id
  const c = (await host.handle(json({ mode: 'join', key: friend.key }))).json.id
  assert.equal(new Set([a, b, c]).size, 3)
  assert.equal(c, friend.key.slice(0, 16))
  let follower = null
  for (let i = 0; i < 200 && !(follower = host.app(c)); i++) await sleep(50) // joining opens in the background
  connect(friend, follower)
  await eventually([friend, follower], async () => (await follower.info()).synced, 'the followed shelf syncs')
  const list = await host.list()
  assert.deepEqual(list.map((s) => [s.id, s.role, s.editor]), [[a, 'editor', 'Sam'], [b, 'editor', 'Sam'], [c, 'reader', 'Rosa']])
  // Separate shelves have separate writer keys.
  assert.notEqual(host.app(a).writerKey, host.app(b).writerKey)

  await host.close()
  host = boot()
  let again
  for (let i = 0; i < 200; i++) {
    again = await host.list()
    if (!again.some((s) => s.status === 'opening')) break
    await sleep(50)
  }
  assert.deepEqual(again.map((s) => [s.id, s.status === 'error' ? s.error : 'ok']), [[a, 'ok'], [b, 'ok'], [c, 'ok']])
  assert.equal((await host.app(a).info()).isAdmin, true) // still the editor after reopening
  await host.close()
})
