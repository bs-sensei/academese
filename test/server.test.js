// HTTP API tests, run against DemoApp (real gate, in-memory storage).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createServer } from '../lib/server.js'
import { DemoApp } from '../lib/demo-app.js'

async function start (as, size = 0) {
  const app = await new DemoApp({ as, size }).ready()
  const server = createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}`
  // A shelf's routes live under /api/s/<id>/; the rest (events, key lookup, the list) don't.
  const url = (p) => base + (/^\/api\/(events|pgp\/|shelves)/.test(p) ? p : p.replace(/^\/api\//, `/api/s/${app.key.slice(0, 16)}/`))
  const get = (p) => fetch(url(p))
  const post = (p, body, headers = { 'x-manual-reviews': '1' }) =>
    fetch(url(p), { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  return { app, server, base, url, get, post, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }) }
}

const DISH = '/manuals/dishwasher-dw450.pdf'

// The demo shelf has two editors (Sam and Marcus), so uploads wait for a second
// sign-off. Marcus gives it, as he would from his own copy.
async function approveAsMarcus (s, path) {
  const p = await s.app.pendingFile(path)
  assert.ok(p, 'expected a proposal waiting at ' + path)
  await s.app._run(s.app.people.marcus, { type: 'approve', path, hash: p.hash })
}

test('serves the page and owner state', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const page = await s.get('/')
  assert.equal(page.status, 200)
  assert.match(await page.text(), /<title>Academese<\/title>/)
  const st = await (await s.get('/api/state')).json()
  assert.equal(st.isAdmin, true)
  assert.equal(st.total, 5)
  const list = await (await s.get('/api/files')).json()
  assert.equal(list.total, 5)
  const dish = list.items.find((f) => f.path === DISH)
  assert.equal(dish.comments, 3)
  assert.equal(dish.average, 3.5)
})

test('rejects writes without the custom header, and foreign Host headers', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const r = await s.post('/api/comment', { path: DISH, text: 'x' }, {})
  assert.equal(r.status, 403)

  const status = await new Promise((resolve, reject) => {
    const req = http.request(s.base + '/api/state', { headers: { host: 'evil.example:80' } }, (res) => { res.resume(); resolve(res.statusCode) })
    req.on('error', reject)
    req.end()
  })
  assert.equal(status, 421)
})

test('member can comment and rate; gate refusals come back as 409 with plain reasons', async (t) => {
  const s = await start('priya'); t.after(s.close)
  const ok = await s.post('/api/comment', { path: DISH, text: 'Torque spec is 4 Nm' })
  assert.equal(ok.status, 200)
  const { comments } = await (await s.get('/api/manual?path=' + encodeURIComponent(DISH))).json()
  assert.equal(comments.at(-1).text, 'Torque spec is 4 Nm')
  assert.equal(comments.at(-1).author, s.app.writerKey)

  const bad = await s.post('/api/rate', { path: DISH, stars: 9 })
  assert.equal(bad.status, 409)
  assert.equal((await bad.json()).error, 'Ratings are whole stars from 1 to 5.')

  const notMine = comments.find((c) => c.authorName === 'Marcus')
  const hide = await s.post('/api/hide', { author: notMine.author, id: notMine.id })
  assert.equal(hide.status, 409)

  const pub = await s.post('/api/unpublish', { path: DISH })
  assert.equal(pub.status, 409)
  assert.equal((await pub.json()).error, 'Only editors can do that.')

  // Members never see hidden comments; they don't get the admin view.
  const st = await (await s.get('/api/state')).json()
  assert.equal(st.isAdmin, false)
  assert.equal(st.writable, true)
})

test('non-member is read-only: writes are 403, files still download', async (t) => {
  const s = await start('guest'); t.after(s.close)
  const st = await (await s.get('/api/state')).json()
  assert.equal(st.writable, false)
  assert.equal(st.role, 'reader')
  const r = await s.post('/api/comment', { path: DISH, text: 'hi' })
  assert.equal(r.status, 403)
  const file = await s.get('/api/file?path=' + encodeURIComponent(DISH) + '&inline=1')
  assert.equal(file.status, 200)
  assert.equal(file.headers.get('content-type'), 'application/pdf')
  assert.match(Buffer.from(await file.arrayBuffer()).toString('latin1'), /^%PDF-1\.4/)
})

test('owner publishes an upload; non-PDF files are served sandboxed', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const up = await fetch(s.url('/api/publish'), {
    method: 'POST',
    headers: { 'x-manual-reviews': '1', 'x-filename': encodeURIComponent('wiring diagram.svg'), 'x-title': encodeURIComponent('Porch light wiring') },
    body: '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>'
  })
  assert.equal(up.status, 200)
  const { path, pending } = await up.json()
  assert.equal(path, '/manuals/wiring-diagram.svg')
  assert.equal(pending, true)
  assert.equal((await (await s.get('/api/files?q=porch')).json()).total, 0) // not live until approved
  await approveAsMarcus(s, path)
  const { items } = await (await s.get('/api/files?q=porch')).json()
  assert.ok(items.some((f) => f.path === path && f.title === 'Porch light wiring'))
  const file = await s.get('/api/file?path=' + encodeURIComponent(path) + '&inline=1')
  assert.match(file.headers.get('content-security-policy'), /sandbox/)
})

test('owner adds and removes members; bad keys get a plain reason', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const bad = await s.post('/api/members', { key: 'nope', name: 'X' })
  assert.equal(bad.status, 409)
  assert.match((await bad.json()).error, /64 hexadecimal/)
  const key = 'c0'.repeat(32)
  assert.equal((await s.post('/api/members', { key: key.toUpperCase(), name: 'Jo' })).status, 200)
  assert.equal((await s.post('/api/members/remove', { key })).status, 200)
  const st = await (await s.get('/api/state')).json()
  assert.equal(st.members.find((m) => m.key === key).active, false)
})

test('server-sent events announce updates', async (t) => {
  const s = await start('priya'); t.after(s.close)
  const ctrl = new AbortController()
  t.after(() => ctrl.abort())
  const res = await fetch(s.base + '/api/events', { signal: ctrl.signal })
  const reader = res.body.getReader()
  const seen = (async () => {
    let buf = ''
    while (!buf.includes('event: update')) {
      const { value, done } = await reader.read()
      if (done) break
      buf += Buffer.from(value).toString()
    }
    return buf
  })()
  await s.post('/api/rate', { path: DISH, stars: 2 })
  assert.match(await seen, /event: update/)
})

test('search covers titles, BibTeX authors and publishers, and signers; year filter; counts follow the search', async (t) => {
  const s = await start('guest', 300); t.after(s.close)
  const all = await (await s.get('/api/files?limit=1')).json()
  assert.equal(all.all, 305)
  assert.equal(all.total, 305)

  const byTitle = await (await s.get('/api/files?q=' + encodeURIComponent('DISHWASHER') + '&limit=200')).json()
  assert.ok(byTitle.total > 1)
  assert.ok(byTitle.items.every((f) => /dishwasher/i.test(f.title)))

  // BibTeX authors; accents are ignored: "tomas" finds "Tomás Ortega".
  const accent = await (await s.get('/api/files?q=tomas&limit=200')).json()
  assert.ok(accent.total > 0)
  assert.ok(accent.items.every((f) => f.authors.includes('Tomás Ortega')))

  // Publishers, including corporate authors.
  const byMaker = await (await s.get('/api/files?q=northfield&limit=200')).json()
  assert.ok(byMaker.total > 1)
  assert.ok(byMaker.items.every((f) => f.publisher === 'Northfield Tool Company'))

  // Signers: Priya wrote the dishwasher manual, and signed (only) the table saw one.
  const byPriya = await (await s.get('/api/files?q=' + encodeURIComponent('priya patel') + '&limit=200')).json()
  assert.deepEqual(byPriya.items.map((f) => f.path).sort(), ['/manuals/dishwasher-dw450.pdf', '/manuals/table-saw-10in.pdf'])
  assert.deepEqual(byPriya.items.find((f) => f.path.includes('saw')).authors, ['Northfield Tool Company'])

  // Both tokens must match, in any field.
  const both = await (await s.get('/api/files?q=' + encodeURIComponent('dishwasher kestrel') + '&limit=200')).json()
  assert.ok(both.total > 0)
  assert.ok(both.items.every((f) => /dishwasher/i.test(f.title) && /kestrel/i.test(f.publisher)))

  // Volumes are the BibTeX year.
  const dw = (await (await s.get('/api/manual?path=' + encodeURIComponent(DISH))).json()).file
  assert.deepEqual([dw.year, dw.date], [2026, '2026-03'])
  const yearCounts = byTitle.years
  const sum = yearCounts.reduce((n, y) => n + y.count, 0)
  assert.equal(sum, byTitle.total)
  const y = yearCounts.find((x) => x.year !== 'unknown').year
  const inYear = await (await s.get(`/api/files?q=dishwasher&year=${y}&limit=200`)).json()
  assert.equal(inYear.total, yearCounts.find((x) => x.year === y).count)
  assert.ok(inYear.items.every((f) => f.year === y))

  const undated = await (await s.get('/api/files?year=unknown&limit=200')).json()
  assert.ok(undated.total > 0)
  assert.ok(undated.items.every((f) => !f.date && f.year === null))
  assert.ok(undated.items.some((f) => f.path === '/manuals/bike-hub-service.pdf'))
  // The old submission fields aren't sent in lists any more.
  assert.ok(undated.items.every((f) => !('submittedBy' in f) && !('submittedAt' in f)))
})

test('sorting and pagination', async (t) => {
  const s = await start('guest', 300); t.after(s.close)
  const p1 = await (await s.get('/api/files?sort=newest&limit=60')).json()
  const p2 = await (await s.get('/api/files?sort=newest&offset=60&limit=60')).json()
  assert.equal(p1.items.length, 60)
  assert.equal(p2.offset, 60)
  const seen = new Set(p1.items.map((f) => f.path))
  assert.ok(p2.items.every((f) => !seen.has(f.path)))
  const dates = p1.items.concat(p2.items).map((f) => f.date).filter(Boolean)
  assert.deepEqual(dates, [...dates].sort().reverse())

  const rated = await (await s.get('/api/files?sort=rating&limit=200')).json()
  const avgs = rated.items.map((f) => f.average ?? -1)
  assert.deepEqual(avgs, [...avgs].sort((a, b) => b - a))

  const titled = await (await s.get('/api/files?sort=title&limit=200')).json()
  const titles = titled.items.map((f) => f.title)
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })
  assert.deepEqual(titles, [...titles].sort(coll.compare))
  assert.ok(titles.indexOf('3D printer PR-218, parts list') < titles.indexOf('10-inch table saw')) // 3 < 10

  const capped = await (await s.get('/api/files?limit=5000')).json()
  assert.equal(capped.items.length, 200)
})

test('previews: owner uploads one, everyone fetches it; manual detail reports it', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const none = await s.get('/api/preview?path=' + encodeURIComponent(DISH))
  assert.equal(none.status, 404)

  const png = Buffer.from('89504e470d0a1a0a', 'hex')
  const up = await fetch(s.url('/api/preview?pages=24&path=') + encodeURIComponent(DISH), {
    method: 'POST', headers: { 'x-manual-reviews': '1', 'content-type': 'image/png' }, body: png
  })
  assert.equal(up.status, 200)
  const { file } = await (await s.get('/api/manual?path=' + encodeURIComponent(DISH))).json()
  assert.equal(file.preview, '/previews' + DISH + '.png')
  assert.equal(file.pages, 24)
  const img = await s.get(`/api/preview?path=${encodeURIComponent(DISH)}&v=${encodeURIComponent(file.preview)}`)
  assert.equal(img.headers.get('content-type'), 'image/png')
  assert.match(img.headers.get('cache-control'), /immutable/)
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), png)

  const bad = await fetch(s.url('/api/preview?path=') + encodeURIComponent(DISH), {
    method: 'POST', headers: { 'x-manual-reviews': '1', 'content-type': 'image/svg+xml' }, body: '<svg/>'
  })
  assert.equal(bad.status, 415)
})

test('members cannot set previews or edit details', async (t) => {
  const s = await start('priya'); t.after(s.close)
  const up = await fetch(s.url('/api/preview?path=') + encodeURIComponent(DISH), {
    method: 'POST', headers: { 'x-manual-reviews': '1', 'content-type': 'image/png' }, body: Buffer.from('x')
  })
  assert.equal(up.status, 500) // the app refuses before the gate is reached
  const edit = await s.post('/api/update-file', { path: DISH, title: 'Mine' })
  assert.equal(edit.status, 409)
  assert.equal((await edit.json()).error, 'Only editors can do that.')
})

test('publish: preview, BibTeX and file in one request; the entry gives title, year and authors', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const preview = Buffer.from('RIFF0000WEBPfake')
  const bib = Buffer.from('@manual{bello2026heat, author = {Bello, Aisha}, title = {Heat pump {HP-200}: installation guide}, organization = {Tidewater Pumps}, year = 2026, month = oct}')
  const pdf = Buffer.from('%PDF-1.4 fake')
  const publish = (bibBytes) => fetch(s.url('/api/publish'), {
    method: 'POST',
    headers: {
      'x-manual-reviews': '1',
      'x-filename': encodeURIComponent('Heat Pump HP-200.pdf'),
      'x-bibtex-length': String(bibBytes.length),
      'x-preview-length': String(preview.length),
      'x-preview-type': 'image/webp',
      'x-pages': '48'
    },
    body: Buffer.concat([preview, bibBytes, pdf])
  })
  const res = await publish(bib)
  assert.equal(res.status, 200)
  const { path } = await res.json()
  assert.equal(path, '/manuals/Heat-Pump-HP-200.pdf')
  await approveAsMarcus(s, path)
  const bytes = Buffer.from(await (await s.get('/api/file?path=' + encodeURIComponent(path))).arrayBuffer())
  assert.deepEqual(bytes, pdf) // the preview and BibTeX were split off correctly
  let { file, bib: b } = await (await s.get('/api/manual?path=' + encodeURIComponent(path))).json()
  assert.deepEqual([file.title, file.year, file.date, file.authors, file.pages, file.preview],
    ['Heat pump HP-200: installation guide', 2026, '2026-10', ['Aisha Bello'], 48, '/previews' + path + '.webp'])
  assert.equal(b.citationText, 'Aisha Bello (2026, October). Heat pump HP-200: installation guide. Tidewater Pumps.')

  // Unreadable or untitled entries are refused before anything is published.
  assert.equal((await publish(Buffer.from('@manual{x, title = {oops'))).status, 400)
  const untitled = await publish(Buffer.from('@manual{x, author = {A B}, year = 2020}'))
  assert.equal((await untitled.json()).error, 'The BibTeX entry needs a title.')

  // A new entry replaces title, year and authors.
  const up = await s.post('/api/update-file', { path, bibtex: '@manual{k, author = {Ortega, Tom{\\\'a}s}, title = {Heat pump HP-200, 2nd printing}, year = 2025}' })
  assert.equal(up.status, 200);
  ({ file } = await (await s.get('/api/manual?path=' + encodeURIComponent(path))).json())
  assert.deepEqual([file.title, file.year, file.authors], ['Heat pump HP-200, 2nd printing', 2025, ['Tomás Ortega']])
  const found = await (await s.get('/api/files?q=tomas%20heat&year=2025')).json()
  assert.equal(found.total, 1)
  // An entry can be replaced, but not removed.
  assert.equal((await (await s.post('/api/update-file', { path, bibtex: '  ' })).json()).error, 'Each article needs a BibTeX entry.')
})

test('serves vendored pdf.js and refuses path tricks', async (t) => {
  const s = await start('guest'); t.after(s.close)
  const js = await s.get('/vendor/pdfjs/pdf.min.mjs')
  assert.equal(js.status, 200)
  assert.match(js.headers.get('content-type'), /javascript/)
  assert.equal((await s.get('/vendor/pdfjs/../../lib/server.js')).status, 404)
  assert.equal((await s.get('/vendor/%2e%2e/index.html')).status, 404)
  assert.equal((await s.get('/api/manual?path=' + encodeURIComponent('/manuals/nope.pdf'))).status, 404)
})

const PRIYA = 'C0416C1B111B0DFC7A0195779AF5816ACEF6715F'
const FIXDIR = new URL('./fixtures/pgp/', import.meta.url)
const fixture = (n) => import('node:fs').then((fs) => fs.readFileSync(new URL(n, FIXDIR), 'utf8'))

test('demo manuals carry real signatures, served as text from the drive', async (t) => {
  const s = await start('guest'); t.after(s.close)
  const { file } = await (await s.get('/api/manual?path=' + encodeURIComponent(DISH))).json()
  assert.equal(file.size, 1867)
  assert.deepEqual(file.signatures.map((x) => x.signer).sort(), ['Dana Whitfield', 'Marcus Hale', 'Olaf Berg', 'Priya Patel'])
  const priya = file.signatures.find((x) => x.fingerprint === PRIYA)
  const sig = await (await s.get('/api/file?path=' + encodeURIComponent(priya.signature))).text()
  assert.equal(sig, await fixture('priya.dishwasher.asc'))
  const key = await (await s.get('/api/file?path=' + encodeURIComponent(priya.key))).text()
  assert.match(key, /^-----BEGIN PGP PUBLIC KEY BLOCK-----/)
  // Signers are searchable like submitters.
  const found = await (await s.get('/api/files?q=olaf')).json()
  assert.deepEqual(found.items.map((f) => f.path), [DISH])
})

test('owner adds and removes signatures; private keys and members are refused', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const ESP = '/manuals/espresso-machine.pdf'
  const body = async (extra = {}) => ({
    path: ESP, fingerprint: PRIYA, signature: await fixture('priya.wrong-file.asc'), key: await fixture('priya.pub.asc'),
    signer: 'Priya Patel', email: 'priya@example.org', source: { kind: 'vks', ref: 'https://keys.openpgp.org' }, created: 1764400000, ...extra
  })
  assert.equal((await s.post('/api/signatures', await body())).status, 200)
  let { file } = await (await s.get('/api/manual?path=' + encodeURIComponent(ESP))).json()
  assert.ok(file.signatures.some((x) => x.fingerprint === PRIYA))

  const priv = await s.post('/api/signatures', await body({ key: '-----BEGIN PGP PRIVATE KEY BLOCK-----\nxx\n-----END PGP PRIVATE KEY BLOCK-----' }))
  assert.equal(priv.status, 400)
  assert.match((await priv.json()).error, /private key/)
  const notArmored = await s.post('/api/signatures', await body({ signature: 'just some text' }))
  assert.equal(notArmored.status, 400)
  const badFpr = await s.post('/api/signatures', await body({ fingerprint: 'nope' }))
  assert.equal(badFpr.status, 409)
  assert.match((await badFpr.json()).error, /fingerprint/)

  assert.equal((await s.post('/api/signatures/remove', { path: ESP, fingerprint: PRIYA })).status, 200);
  ({ file } = await (await s.get('/api/manual?path=' + encodeURIComponent(ESP))).json())
  assert.ok(!file.signatures.some((x) => x.fingerprint === PRIYA))

  // Updating a stored key: owner only, public keys only.
  assert.equal((await s.post('/api/keys', { fingerprint: PRIYA, key: await fixture('priya.pub.asc') })).status, 200)
  assert.equal((await s.post('/api/keys', { fingerprint: 'zz', key: await fixture('priya.pub.asc') })).status, 400)

  const m = await start('priya'); t.after(m.close)
  const denied = await m.post('/api/signatures', await body())
  assert.equal(denied.status, 403)
  assert.equal((await m.post('/api/keys', { fingerprint: PRIYA, key: await fixture('priya.pub.asc') })).status, 403)
})

test('key lookup route: passes the query through and maps failures', async (t) => {
  const app = await new DemoApp({ as: 'guest', size: 0 }).ready()
  const seen = []
  const server = createServer(app, {
    lookupKey: async (q) => {
      seen.push(q)
      if (q.email) throw Object.assign(new Error('No key found. example.org: not found'), { status: 404 })
      return { data: 'ARMORED', format: 'armored', source: { kind: 'vks', ref: 'https://keys.openpgp.org' }, url: 'https://keys.openpgp.org/x' }
    }
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}`
  const post = (body, headers = { 'x-manual-reviews': '1' }) => fetch(base + '/api/pgp/lookup', { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) })
  const ok = await post({ fingerprint: PRIYA })
  assert.equal(ok.status, 200)
  assert.equal((await ok.json()).source.kind, 'vks')
  const miss = await post({ email: 'x@example.org' })
  assert.equal(miss.status, 404)
  assert.match((await miss.json()).error, /No key found/)
  assert.equal((await post({ fingerprint: PRIYA }, {})).status, 403) // writes-only header guards it too
  assert.deepEqual(seen, [{ fingerprint: PRIYA }, { email: 'x@example.org' }])
  // The page's verification module is served next to it.
  const mod = await fetch(base + '/pgp.mjs')
  assert.match(mod.headers.get('content-type'), /javascript/)
})

const BIB = `@Manual{ dw450,
  author = {M{\\"u}ller, J{\\"o}rg and Priya Patel},
  title = "Dishwasher {DW-450}: Owner's Manual",
  organization = {BSH},
  year = 2026, month = mar }`

test('BibTeX: stored tidily, rejected when unreadable; the citation is rendered from it', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const ok = await s.post('/api/update-file', { path: DISH, bibtex: BIB })
  assert.equal(ok.status, 200)
  const m = await (await s.get('/api/manual?path=' + encodeURIComponent(DISH))).json()
  assert.equal(m.bib.generated, false)
  assert.match(m.bib.entry, /^@manual\{dw450,\n {2}author {7}= \{M\{\\"u\}ller, J\{\\"o\}rg and Priya Patel\},/)
  assert.match(m.bib.entry, /month {8}= mar\n/)
  assert.deepEqual(m.bib.summary.authors, ['Jörg Müller', 'Priya Patel'])
  assert.equal(m.file.title, "Dishwasher DW-450: Owner's Manual") // the entry's title
  assert.equal(m.bib.citationText, "Jörg Müller and Priya Patel (2026, March). Dishwasher DW-450: Owner's Manual. BSH.")
  assert.deepEqual(m.bib.citation.filter((x) => x.em).map((x) => x.text), ["Dishwasher DW-450: Owner's Manual"])

  const bad = await s.post('/api/update-file', { path: DISH, bibtex: '@manual{x, title = {never closed' })
  assert.equal(bad.status, 400)
  assert.match((await bad.json()).error, /could not be read/)
  const two = await s.post('/api/update-file', { path: DISH, bibtex: '@misc{a, title={A}} @misc{b, title={B}}' })
  assert.match((await two.json()).error, /2 entries/)

  // Search finds BibTeX authors; list results carry them but not the whole entry.
  const found = await (await s.get('/api/files?q=' + encodeURIComponent('jörg'))).json()
  assert.equal(found.items[0].path, DISH)
  assert.deepEqual(found.items[0].authors, ['Jörg Müller', 'Priya Patel'])
  assert.equal(found.items[0].bibtex, undefined)
  assert.equal(found.items[0].hasBibtex, true)
})

test('BibTeX: articles without an entry get a generated @article one', async (t) => {
  const s = await start('guest')
  t.after(s.close)
  // The bike hub manual predates BibTeX on this shelf: no entry, no signers, no date.
  const { bib, file } = await (await s.get('/api/manual?path=' + encodeURIComponent('/manuals/bike-hub-service.pdf'))).json()
  assert.equal(bib.generated, true)
  assert.match(bib.entry, /^@article\{articlendrear,/)
  assert.doesNotMatch(bib.entry, /author/) // a submitter is not an author
  assert.deepEqual(bib.summary.authors, [])
  assert.match(bib.entry, new RegExp(`howpublished = \\{Journal:[0-9A-F]{4}-[0-9A-F]{4}${file.path}\\}`))
  assert.match(bib.citationText, /^Rear hub service, 8-speed \(n\.d\.\)\. Journal of Practical Repair\. Academese [0-9A-F]{4}-[0-9A-F]{4}, article 5\. Journal:/)
  const mod = await s.get('/bibtex.mjs')
  assert.match(mod.headers.get('content-type'), /javascript/)
  assert.match(await mod.text(), /export function parseBibtex/)
})

test('events name the shelf they are about; the shelf list answers for one fixed shelf', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const id = s.app.key.slice(0, 16)
  const list = await (await s.get('/api/shelves')).json()
  assert.deepEqual(list.shelves.map((x) => [x.id, x.role, x.editor]), [[id, 'editor', 'Sam']])
  assert.equal(list.canAdd, false)
  assert.equal((await s.post('/api/shelves', { mode: 'create', name: 'X' })).status, 400)
  assert.equal((await fetch(s.base + '/api/s/ffffffffffffffff/state')).status, 404)
  assert.equal((await fetch(s.base + '/api/state')).status, 404) // shelf routes always name the shelf

  const ctrl = new AbortController()
  const res = await fetch(s.base + '/api/events', { signal: ctrl.signal })
  const reader = res.body.getReader()
  const seen = (async () => {
    let text = ''
    while (!/event: update\ndata: \{"shelf":"[0-9a-f]{16}"\}/.test(text)) text += new TextDecoder().decode((await reader.read()).value)
    ctrl.abort()
    return text
  })()
  await s.post('/api/comment', { path: DISH, text: 'Hello from a test' })
  assert.match(await seen, new RegExp(`data: \\{"shelf":"${id}"\\}`))
})

test('serves the journal’s own images from ui/ (logo, favicon), and nothing else from there', async (t) => {
  const fs = await import('node:fs/promises')
  const logo = new URL('../ui/test-logo.png', import.meta.url)
  await fs.writeFile(logo, Buffer.from('89504e470d0a1a0a', 'hex'))
  const s = await start('guest')
  t.after(async () => { await s.close(); await fs.rm(logo, { force: true }) })
  const res = await s.get('/test-logo.png')
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('content-type'), 'image/png')
  assert.equal((await s.get('/missing-logo.jpg')).status, 404)
  assert.equal((await s.get('/index.html.jpg')).status, 404)
  assert.equal((await fetch(s.base + '/..%2Fpackage.json')).status, 404)
})
