// The desktop app's main <-> worker path, end to end, without Electron or Bare:
// the real main-process RPC client talks to the real worker logic over an
// in-memory pipe, with DemoApp (saved to a temp dir) standing in for ReviewApp.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createRequire } from 'node:module'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { startShelfWorker } from '../lib/shelf-worker.js'
import { encodeFrame, decodeFrame, parseQuery } from '../lib/rpc-host.js'
import { DemoApp } from '../lib/demo-app.js'

const require = createRequire(import.meta.url)
const { createRpcClient, encodeFrame: encodeMain, decodeFrame: decodeMain } = require('../desktop/electron/rpc-client.js')

const codec = { encode: (s) => new TextEncoder().encode(s), decode: (u8) => new TextDecoder().decode(u8) }

// Two framed ends: each write() is delivered to the other side as one frame.
function pipePair () {
  const a = new EventEmitter()
  const b = new EventEmitter()
  a.write = (buf) => { setImmediate(() => b.emit('data', Uint8Array.from(buf))) }
  b.write = (buf) => { setImmediate(() => a.emit('data', Buffer.from(buf))) }
  return [a, b]
}

async function boot (dir, as = 'owner') {
  const [mainEnd, workerEnd] = pipePair()
  const configFile = path.join(dir, 'shelf.json')
  const host = await startShelfWorker({
    pipe: workerEnd,
    codec,
    readConfig: () => fs.readFile(configFile, 'utf8').then(JSON.parse),
    writeConfig: (cfg) => fs.writeFile(configFile, JSON.stringify(cfg)),
    // A created shelf gets the full demo content, so there is something to test against.
    openShelf: ({ dir: d, name }) => new DemoApp({ as, size: 0, dir: path.join(dir, d), ownerName: name }).ready()
  })
  const rpc = createRpcClient(mainEnd)
  const call = async (method, p, { query = '', json, body, headers = {} } = {}) => {
    const h = { 'x-manual-reviews': '1', ...headers }
    let b = body || null
    if (json !== undefined) { h['content-type'] = 'application/json'; b = Buffer.from(JSON.stringify(json)) }
    return rpc.request({ method, path: p, query, headers: h }, b)
  }
  return { rpc, call, host }
}

test('first run: add a shelf, use it over the pipe, add another, and it all survives a restart', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shelf-desktop-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))

  let { rpc, call, host } = await boot(dir)
  const events = []
  rpc.onEvent((name, shelf) => events.push([name, shelf]))

  const empty = await call('GET', '/api/shelves')
  assert.deepEqual(empty.json, { shelves: [], canAdd: true, canJoin: true })
  assert.equal((await call('GET', '/api/s/0123456789abcdef/state')).status, 404)

  const badJoin = await call('POST', '/api/shelves', { json: { mode: 'join', key: 'not-a-key' } })
  assert.equal(badJoin.status, 400)
  assert.match(badJoin.json.error, /64 letters/)
  assert.equal((await call('POST', '/api/shelves', { json: { mode: 'create', name: '  ' } })).status, 400)

  const created = await call('POST', '/api/shelves', { json: { mode: 'create', name: 'Sam' } })
  assert.equal(created.status, 200)
  const id = created.json.id
  assert.match(id, /^[0-9a-f]{16}$/)
  const S = (route) => `/api/s/${id}${route}`

  const state = await call('GET', S('/state'))
  assert.equal(state.status, 200)
  assert.equal(state.json.isAdmin, true)
  assert.equal(state.json.key.slice(0, 16), id)

  const DISH = '/manuals/dishwasher-dw450.pdf'
  const posted = await call('POST', S('/comment'), { json: { path: DISH, text: 'Posted from the desktop app' } })
  assert.equal(posted.status, 200)
  const refused = await call('POST', S('/rate'), { json: { path: DISH, stars: 0 } })
  assert.equal(refused.status, 409)
  assert.equal(refused.json.error, 'Ratings are whole stars from 1 to 5.')

  // Binary responses come through intact.
  const file = await call('GET', S('/file'), { query: 'path=' + encodeURIComponent(DISH) + '&inline=1' })
  assert.equal(file.headers['content-type'], 'application/pdf')
  assert.match(file.body.subarray(0, 8).toString('latin1'), /^%PDF-1\.4/)

  // Binary requests too: publish with a preview and BibTeX split out of the body.
  const preview = Buffer.from('RIFF0000WEBPfake')
  const bib = Buffer.from('@manual{boiler, title = {Boiler BX-1}, year = 2026}')
  const pdf = Buffer.from('%PDF-1.4 desktop upload')
  const pub = await call('POST', S('/publish'), {
    headers: { 'x-filename': 'Boiler.pdf', 'x-bibtex-length': String(bib.length), 'x-preview-length': String(preview.length), 'x-preview-type': 'image/webp', 'x-pages': '3' },
    body: Buffer.concat([preview, bib, pdf])
  })
  assert.equal(pub.status, 200)
  // This shelf has a second editor (Marcus), who signs off from his own copy.
  const shelfApp = host.app(id)
  await shelfApp._run(shelfApp.people.marcus, { type: 'approve', path: pub.json.path, hash: (await shelfApp.pendingFile(pub.json.path)).hash })
  const back = await call('GET', S('/file'), { query: 'path=' + encodeURIComponent(pub.json.path) })
  assert.deepEqual(back.body, pdf)
  assert.equal((await call('GET', S('/files'), { query: 'q=bx-1' })).json.total, 1)

  // Events reach the main process after writes, labelled with the shelf.
  await new Promise((resolve) => setTimeout(resolve, 200))
  assert.ok(events.some(([n, s]) => n === 'update' && s === id))

  // A second shelf in the same app: separate data, its own label.
  const second = (await call('POST', '/api/shelves', { json: { mode: 'create', name: 'Rosa', label: 'Workshop' } })).json.id
  assert.notEqual(second, id)
  assert.equal((await call('GET', `/api/s/${second}/files`, { query: 'q=bx-1' })).json.total, 0)
  assert.equal((await call('POST', '/api/shelves/rename', { json: { id, label: '  Home  manuals ' } })).json.label, 'Home manuals')
  const listed = (await call('GET', '/api/shelves')).json.shelves
  assert.deepEqual(listed.map((x) => [x.id, x.label, x.role, x.editor]), [[id, 'Home manuals', 'editor', 'Sam'], [second, 'Workshop', 'editor', 'Rosa']])
  assert.ok(events.some(([n]) => n === 'shelves'))

  // Clean shutdown, then restart: both shelves reopen, data still there.
  await rpc.shutdown(2000);
  ({ rpc, call } = await boot(dir))
  assert.deepEqual((await call('GET', '/api/shelves')).json.shelves.map((x) => [x.id, x.label]), [[id, 'Home manuals'], [second, 'Workshop']])
  const again = await call('GET', S('/manual'), { query: 'path=' + encodeURIComponent(DISH) })
  assert.equal(again.json.comments.at(-1).text, 'Posted from the desktop app')
  assert.equal((await call('GET', S('/files'), { query: 'q=bx-1' })).json.total, 1)

  // Leaving a shelf forgets it, but keeps its data on disk.
  assert.equal((await call('POST', '/api/shelves/remove', { json: { id: second } })).status, 200)
  assert.equal((await call('GET', `/api/s/${second}/state`)).status, 404)
  assert.deepEqual((await call('GET', '/api/shelves')).json.shelves.map((x) => x.id), [id])
  const saved = JSON.parse(await fs.readFile(path.join(dir, 'shelf.json'), 'utf8'))
  assert.equal(saved.shelves.length, 1)
  assert.ok((await fs.readdir(path.join(dir, 'shelves'))).length >= 2)

  // Adding it back by its key reopens the same data: still Rosa's shelf, still its editor.
  const secondKey = listed.find((x) => x.id === second).key
  assert.equal((await call('POST', '/api/shelves', { json: { mode: 'join', key: secondKey } })).json.id, second)
  const back2 = await call('GET', `/api/s/${second}/state`)
  assert.equal(back2.json.isAdmin, true)
  assert.equal(back2.json.name, 'Rosa')
  assert.equal((await call('POST', '/api/shelves', { json: { mode: 'join', key: secondKey } })).status, 409)
  await rpc.shutdown(2000)
})

test('a single-shelf config from an older version opens as the first shelf, from where it was', async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'shelf-desktop-'))
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const key = 'ab'.repeat(32)
  await fs.writeFile(path.join(dir, 'shelf.json'), JSON.stringify({ baseKey: key, name: 'Sam' }))
  const [mainEnd, workerEnd] = pipePair()
  const rpc = createRpcClient(mainEnd)
  const opened = []
  // Start the request before the worker has even started opening: it waits instead of failing.
  const pendingState = rpc.request({ method: 'GET', path: `/api/s/${key.slice(0, 16)}/state`, headers: {} })
  await startShelfWorker({
    pipe: workerEnd,
    codec,
    readConfig: () => fs.readFile(path.join(dir, 'shelf.json'), 'utf8').then(JSON.parse),
    writeConfig: async () => {},
    openShelf: async (o) => { opened.push(o); await new Promise((resolve) => setTimeout(resolve, 150)); return new DemoApp({ size: 0 }).ready() }
  })
  const res = await pendingState
  assert.equal(res.status, 200)
  assert.deepEqual(opened, [{ bootstrap: key, name: null, dir: 'corestore', mirror: false }])
  await rpc.shutdown(1000)
})

test('the client fails in-flight requests if the worker goes away', async () => {
  const [mainEnd] = pipePair()
  const rpc = createRpcClient(mainEnd)
  const p = rpc.request({ method: 'GET', path: '/api/state', headers: {} })
  mainEnd.emit('close')
  await assert.rejects(p, /worker stopped/)
})

// ---- "Open in your PDF app": never hangs, and goes to Windows under WSL ----
const { openWithSystem, isWsl, GAVE_UP } = require('../desktop/electron/open-file.js')

function fakeSpawn (behaviour) {
  const calls = []
  const spawn = (cmd, args) => {
    calls.push([cmd, ...args])
    const child = new EventEmitter()
    child.unref = () => {}
    setImmediate(() => behaviour[cmd] === 'missing' ? child.emit('error', Object.assign(new Error(`spawn ${cmd} ENOENT`), { code: 'ENOENT' })) : child.emit('spawn'))
    return child
  }
  spawn.calls = calls
  return spawn
}
const linux = { platform: 'linux', env: {}, readFile: () => 'Linux version 6.8.0-generic' }
const wsl = { platform: 'linux', env: {}, readFile: () => 'Linux version 5.15.153.1-microsoft-standard-WSL2' }

test('WSL is detected from the environment or /proc/version', () => {
  assert.equal(isWsl(wsl), true)
  assert.equal(isWsl({ ...linux, env: { WSL_DISTRO_NAME: 'Ubuntu' } }), true)
  assert.equal(isWsl(linux), false)
  assert.equal(isWsl({ platform: 'darwin', env: { WSL_DISTRO_NAME: 'x' }, readFile: () => '' }), false)
})

test('under WSL, files go to Windows: wslview first', async () => {
  const spawn = fakeSpawn({})
  await openWithSystem('/tmp/manual-shelf/1/a b.pdf', { ...wsl, spawn, execFileSync: () => { throw new Error('not needed') } })
  assert.deepEqual(spawn.calls, [['wslview', '/tmp/manual-shelf/1/a b.pdf']])
})

test('under WSL without wslview, explorer.exe gets the Windows path', async () => {
  const spawn = fakeSpawn({ wslview: 'missing' })
  const execFileSync = (cmd, args) => { assert.deepEqual([cmd, ...args], ['wslpath', '-w', '/tmp/x.pdf']); return '\\\\wsl.localhost\\Ubuntu\\tmp\\x.pdf\n' }
  await openWithSystem('/tmp/x.pdf', { ...wsl, spawn, execFileSync })
  assert.deepEqual(spawn.calls.at(-1), ['explorer.exe', '\\\\wsl.localhost\\Ubuntu\\tmp\\x.pdf'])
})

test('elsewhere, shell.openPath is used; its errors are reported', async () => {
  let opened = null
  await openWithSystem('/tmp/x.pdf', { ...linux, shell: { openPath: async (f) => { opened = f; return '' } } })
  assert.equal(opened, '/tmp/x.pdf')
  await assert.rejects(openWithSystem('/tmp/x.pdf', { ...linux, shell: { openPath: async () => 'No application is registered' } }), /No application/)
})

test('a system that never answers gets a clear error instead of a hang', async () => {
  const never = new Promise(() => {})
  const started = Date.now()
  await assert.rejects(openWithSystem('/tmp/x.pdf', { ...linux, timeout: 60, shell: { openPath: () => never } }), (err) => err.message === GAVE_UP)
  assert.ok(Date.now() - started < 1000)
})
