// Journal details, the public website (lib/site*.js) and DOIs from Zenodo.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import nodePath from 'node:path'
import { createRequire } from 'node:module'
import { DemoApp } from '../lib/demo-app.js'
import { createServer } from '../lib/server.js'
import { buildSite } from '../lib/site.js'
import { writeSite } from '../lib/site-writer.js'
import { createSiteServer } from '../lib/site-server.js'
import * as bib from '../lib/bibtex.js'

const zenodo = createRequire(import.meta.url)('../lib/zenodo.cjs')
const DISH = '/manuals/dishwasher-dw450.pdf'
const tmp = () => fs.mkdtemp(nodePath.join(os.tmpdir(), 'academese-site-'))
const lastReject = async (app) => (await app.rejects()).at(-1)

// ---- journal details ------------------------------------------------------------

test('journal details: only the administrator sets them, and they are checked', async () => {
  const app = await new DemoApp({ size: 0 }).ready()
  assert.equal((await app.journal()).title, 'Journal of Practical Repair')
  await app.setJournal({ issn: '2049-363x', site: { public: true, url: 'https://j.example.org///' } })
  const j = await app.journal()
  assert.equal(j.issn, '2049-363X')
  assert.deepEqual(j.site, { public: true, url: 'https://j.example.org' })
  assert.equal(j.title, 'Journal of Practical Repair') // fields left out keep their value

  for (const [fields, reason] of [
    [{ issn: '12345678' }, 'bad-journal-issn'],
    [{ license: 'GPL' }, 'bad-journal-license'],
    [{ contact: 'nobody' }, 'bad-journal-contact'],
    [{ site: { url: 'javascript:alert(1)' } }, 'bad-journal-site-url'],
    [{ zenodoCommunity: 'Has Spaces' }, 'bad-journal-zenodoCommunity'],
    [{ title: 'x'.repeat(201) }, 'bad-journal-title']
  ]) {
    await app.setJournal(fields)
    assert.equal((await lastReject(app)).reason, reason)
  }

  const priya = await new DemoApp({ size: 0, as: 'priya' }).ready()
  await priya._run(priya.people.marcus, { v: 2, type: 'set-journal', title: 'Hijacked' }) // an editor, not the administrator
  assert.equal((await lastReject(priya)).reason, 'admin-only')
  assert.equal((await priya.journal()).title, 'Journal of Practical Repair')
})

test('journal details over HTTP, with how ready the journal is for indexing', async (t) => {
  const app = await new DemoApp({ size: 4 }).ready()
  const server = createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}/api/s/${app.key.slice(0, 16)}`
  const post = (p, body) => fetch(base + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-manual-reviews': '1' }, body: JSON.stringify(body) })

  const got = await (await fetch(base + '/journal')).json()
  assert.equal(got.journal.title, 'Journal of Practical Repair')
  assert.equal(got.readiness.articles, 9)
  assert.equal(got.readiness.withAbstract, 2)

  const bad = await post('/journal', { issn: 'nope' })
  assert.equal(bad.status, 409)
  assert.match((await bad.json()).error, /1234-567X/)
  const ok = await post('/journal', { issn: '2049-3630', site: { public: true, url: 'https://j.example.org' } })
  assert.equal(ok.status, 200)
  const st = await (await fetch(base + '/state')).json()
  assert.equal(st.journal.issn, '2049-3630')
  assert.equal(st.journal.site.public, true)
  const list = await (await fetch(`http://127.0.0.1:${server.address().port}/api/shelves`)).json()
  assert.equal(list.shelves[0].title, 'Journal of Practical Repair')
})

// ---- BibTeX helpers -----------------------------------------------------------------

test('BibTeX: author parts and setting one field', () => {
  assert.deepEqual(bib.authorParts('Doe, Jane and Bob Smith and {ACME Corp.} and Ludwig van Beethoven and M{\\"u}ller, J{\\"o}rg and others'), [
    { given: 'Jane', family: 'Doe' },
    { given: 'Bob', family: 'Smith' },
    { name: 'ACME Corp.' },
    { given: 'Ludwig', family: 'van Beethoven' },
    { given: 'Jörg', family: 'Müller' }
  ])
  const text = bib.withField('@article{x, title={T}, year=2026, abstract={A}}', 'doi', '10.5281/zenodo.1')
  assert.match(text, /year\s+= \{2026\},\n {2}doi\s+= \{10\.5281\/zenodo\.1\},\n {2}abstract/)
  assert.doesNotMatch(bib.withField(text, 'doi', ''), /doi/)
  assert.equal(bib.withField('not bibtex', 'doi', 'x'), null)
})

// ---- the website ----------------------------------------------------------------------

test('site: nothing until the journal is made public', async () => {
  const app = await new DemoApp({ size: 0 }).ready()
  const plan = await buildSite(app)
  assert.equal(plan.public, false)
  assert.equal(plan.pages.size, 0)
})

test('site: pages Google Scholar can read, with citation tags, abstracts and the PDF', async () => {
  const app = await new DemoApp({ size: 2 }).ready()
  await app.setJournal({ issn: '2049-3630', site: { public: true, url: 'https://repair.example.org' } })
  const f = await app.file(DISH)
  // As a journal article (the demo's entries are @manual), which the site files under the journal.
  await app.updateFile(DISH, { bibtex: bib.withField(f.bibtex.replace('@manual', '@article'), 'doi', '10.5281/zenodo.42') })
  const plan = await buildSite(app)
  assert.equal(plan.public, true)
  const n = f.seq
  const page = plan.pages.get(`articles/${n}/index.html`)
  assert.match(page, /<meta name="citation_title" content="Dishwasher DW-450">/)
  assert.match(page, /<meta name="citation_author" content="Patel, Priya">/)
  assert.match(page, /<meta name="citation_author" content="Whitfield, Dana">/)
  assert.match(page, /<meta name="citation_publication_date" content="2026\/03">/)
  assert.match(page, /<meta name="citation_journal_title" content="Journal of Practical Repair">/)
  assert.match(page, /<meta name="citation_issn" content="2049-3630">/)
  assert.match(page, /<meta name="citation_doi" content="10.5281\/zenodo.42">/)
  assert.match(page, new RegExp(`<meta name="citation_pdf_url" content="https://repair.example.org/articles/${n}/dishwasher-dw450.pdf">`))
  assert.match(page, /<h2>Abstract<\/h2>\s*<p>Installation, daily use/)
  assert.match(page, /creativecommons.org\/licenses\/by\/4.0/)
  assert.match(plan.pages.get(`articles/${n}/cite.bib`), /journal\s+= \{\{Journal of Practical Repair\}\}/)
  assert.deepEqual(plan.files.find((x) => x.path === DISH), { out: `articles/${n}/dishwasher-dw450.pdf`, path: DISH, hash: f.hash ?? null, size: f.size })

  const index = plan.pages.get('index.html')
  assert.match(index, new RegExp(`<a class="title" href="articles/${n}/">Dishwasher DW-450</a>`))
  assert.match(index, /<h2 id="vol-2026">Volume 2026<\/h2>/)
  assert.match(plan.pages.get('about.html'), /<h2>Editorial board<\/h2>[\s\S]*Sam[\s\S]*Managing editor[\s\S]*Marcus Hale/)
  assert.match(plan.pages.get('sitemap.xml'), /<loc>https:\/\/repair.example.org\/articles\/1\/<\/loc>/)
  assert.match(plan.pages.get('robots.txt'), /Sitemap: https:\/\/repair.example.org\/sitemap.xml/)
  // Proposals waiting for sign-off are not on the site.
  assert.ok(![...plan.pages.keys()].some((k) => /heat-pump/.test(plan.pages.get(k)) && k.endsWith('.html')))
  assert.ok(plan.warnings.some((w) => /no abstract/.test(w)))
})

test('site: titles and abstracts are escaped', async () => {
  const app = await new DemoApp({ size: 0 }).ready()
  await app.setJournal({ title: 'J <b>&</b>', site: { public: true, url: '' } })
  await app.updateFile(DISH, { bibtex: '@article{x, title={<script>alert(1)</script>}, author={Doe, Jane}, year=2026, abstract={a "quoted" <i>thing</i>}}' })
  const plan = await buildSite(app)
  const all = [...plan.pages].filter(([k]) => k.endsWith('.html')).map(([, v]) => v).join('\n')
  assert.doesNotMatch(all, /<script>|<i>thing|<b>&/)
  assert.match(all, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.ok(!plan.pages.has('sitemap.xml'))
  assert.ok(plan.warnings.some((w) => /address isn’t set/.test(w)))
})

test('site writer: writes once, rewrites only what changed, removes taken-down articles, and everything when made private', async (t) => {
  const dir = await tmp()
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  await fs.writeFile(nodePath.join(dir, 'CNAME'), 'repair.example.org\n') // not ours: never touched
  const app = await new DemoApp({ size: 2 }).ready()
  await app.setJournal({ site: { public: true, url: 'https://repair.example.org' } })
  const seq = (await app.file(DISH)).seq

  const first = await writeSite(dir, app)
  assert.equal(first.public, true)
  assert.ok(first.changed)
  const pdf = await fs.readFile(nodePath.join(dir, `articles/${seq}/dishwasher-dw450.pdf`))
  assert.deepEqual(pdf, await app.readFile(DISH))
  assert.ok((await fs.stat(nodePath.join(dir, 'assets/fonts/CrimsonText-Regular.woff'))).size > 0)

  const again = await writeSite(dir, app)
  assert.equal(again.changed, false)

  await app.suspend(DISH)
  const down = await writeSite(dir, app)
  assert.ok(down.removed.includes(`articles/${seq}/dishwasher-dw450.pdf`))
  await assert.rejects(fs.stat(nodePath.join(dir, `articles/${seq}`)))
  assert.doesNotMatch(await fs.readFile(nodePath.join(dir, 'index.html'), 'utf8'), /Dishwasher/)

  await app.setJournal({ site: { public: false } })
  const off = await writeSite(dir, app)
  assert.equal(off.public, false)
  assert.deepEqual((await fs.readdir(dir)).sort(), ['.academese-site.json', 'CNAME'])
})

test('site writer: an article whose bytes are not here yet is left out, not half-published', async (t) => {
  const dir = await tmp()
  t.after(() => fs.rm(dir, { recursive: true, force: true }))
  const app = await new DemoApp({ size: 0 }).ready()
  await app.setJournal({ site: { public: true, url: 'https://repair.example.org' } })
  const real = app.readFile.bind(app)
  app.readFile = async (path, o) => { if (path === DISH) throw new Error('not here'); return real(path, o) }
  const r = await writeSite(dir, app)
  assert.deepEqual(r.missing, [DISH])
  assert.doesNotMatch(await fs.readFile(nodePath.join(dir, 'index.html'), 'utf8'), /Dishwasher/)
  app.readFile = real
  const later = await writeSite(dir, app)
  assert.deepEqual(later.missing, [])
  assert.match(await fs.readFile(nodePath.join(dir, 'index.html'), 'utf8'), /Dishwasher/)
})

test('site server: pages, redirects for folders, 404s, and nothing private', async (t) => {
  const dir = await tmp()
  const app = await new DemoApp({ size: 0 }).ready()
  await app.setJournal({ site: { public: true, url: 'https://repair.example.org' } })
  await writeSite(dir, app)
  const server = createSiteServer(dir)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { server.close(); await fs.rm(dir, { recursive: true, force: true }) })
  const base = `http://127.0.0.1:${server.address().port}`
  const home = await fetch(base + '/')
  assert.equal(home.status, 200)
  assert.match(home.headers.get('content-type'), /text\/html/)
  const seq = (await app.file(DISH)).seq
  const folder = await fetch(`${base}/articles/${seq}`, { redirect: 'manual' })
  assert.equal(folder.status, 301)
  assert.equal(folder.headers.get('location'), `/articles/${seq}/`)
  const pdf = await fetch(`${base}/articles/${seq}/dishwasher-dw450.pdf`)
  assert.equal(pdf.headers.get('content-type'), 'application/pdf')
  assert.equal((await fetch(base + '/nope.html')).status, 404)
  assert.equal((await fetch(base + '/.academese-site.json')).status, 404)
  assert.equal((await fetch(base + '/%2e%2e/etc/passwd')).status, 404)
  assert.equal((await fetch(base + '/', { method: 'POST' })).status, 405)
})

// ---- Zenodo -------------------------------------------------------------------------

const TOKEN = 'abcdefghijklmnopqrstuvwxyz0123456789'
const META = { title: 'Dishwasher DW-450', creators: [{ name: 'Patel, Priya' }], publication_date: '2026-03-01', license: 'cc-by-4.0', description: '<p>About it.</p>', communities: [{ identifier: 'repair' }, { identifier: 'Bad One' }] }

function fakeZenodo ({ failAt = null } = {}) {
  const calls = []
  const J = (o, status = 200) => new Response(JSON.stringify(o), { status, headers: { 'content-type': 'application/json' } })
  const fetch = async (url, init) => {
    calls.push({ method: init.method, url, auth: init.headers.authorization, body: init.body })
    if (url === 'https://zenodo.org/api/deposit/depositions') return J({ id: 9, links: { bucket: 'https://zenodo.org/api/files/b-1', html: 'https://zenodo.org/deposit/9' } }, 201)
    if (url.startsWith('https://zenodo.org/api/files/b-1/')) return failAt === 'upload' ? J({ message: 'Quota exceeded' }, 400) : J({})
    if (url === 'https://zenodo.org/api/deposit/depositions/9' && init.method === 'PUT') {
      return failAt === 'metadata' ? J({ message: 'Validation error.', errors: [{ field: 'metadata.creators', messages: ['Missing data.'] }] }, 400) : J({ id: 9 })
    }
    if (url === 'https://zenodo.org/api/deposit/depositions/9/actions/publish') return J({ id: 9, doi: '10.5281/zenodo.9', links: { record_html: 'https://zenodo.org/records/9' } }, 202)
    return J({ message: 'unexpected ' + url }, 500)
  }
  return { calls, fetch }
}
const frame = (header, data) => {
  const h = Buffer.from(JSON.stringify(header))
  const len = Buffer.alloc(4); len.writeUInt32BE(h.length)
  return Buffer.concat([len, h, Buffer.from(data)])
}

test('zenodo: create, upload, describe, publish, and the DOI comes back', async () => {
  const z = fakeZenodo()
  const r = await zenodo.handleDeposit(frame({ token: TOKEN, filename: '/manuals/dish washer.pdf', metadata: META }, 'PDF-BYTES'), { fetch: z.fetch })
  assert.deepEqual(r, { doi: '10.5281/zenodo.9', url: 'https://doi.org/10.5281/zenodo.9', record: 'https://zenodo.org/records/9', sandbox: false })
  assert.deepEqual(z.calls.map((c) => c.method), ['POST', 'PUT', 'PUT', 'POST'])
  assert.ok(z.calls.every((c) => c.auth === 'Bearer ' + TOKEN))
  assert.equal(z.calls[1].url, 'https://zenodo.org/api/files/b-1/dish%20washer.pdf')
  assert.equal(Buffer.from(z.calls[1].body).toString(), 'PDF-BYTES')
  const meta = JSON.parse(z.calls[2].body).metadata
  assert.equal(meta.access_right, 'open')
  assert.equal(meta.publication_type, 'article')
  assert.deepEqual(meta.communities, [{ identifier: 'repair' }]) // the malformed one dropped
})

test('zenodo: refusals are explained, and a half-made draft is pointed to', async () => {
  await assert.rejects(zenodo.handleDeposit(frame({ token: 'short', metadata: META }, 'x'), { fetch: fakeZenodo().fetch }), /personal access token/)
  await assert.rejects(zenodo.handleDeposit(frame({ token: TOKEN, metadata: { ...META, creators: [] } }, 'x'), { fetch: fakeZenodo().fetch }), /at least one author/)
  await assert.rejects(zenodo.handleDeposit(frame({ token: TOKEN, metadata: { ...META, publication_date: '2026' } }, 'x'), { fetch: fakeZenodo().fetch }), /publication date/)
  await assert.rejects(zenodo.handleDeposit(Buffer.from([0, 0, 0, 99, 1]), { fetch: fakeZenodo().fetch }), /expected format/)
  const z = fakeZenodo({ failAt: 'metadata' })
  await assert.rejects(zenodo.handleDeposit(frame({ token: TOKEN, metadata: META }, 'x'), { fetch: z.fetch }), (err) => {
    assert.match(err.message, /metadata\.creators: Missing data\./)
    assert.match(err.message, /draft was left on Zenodo: https:\/\/zenodo.org\/deposit\/9/)
    assert.equal(err.draft, 'https://zenodo.org/deposit/9')
    return true
  })
  const bad = async () => new Response('{"message":"bad token"}', { status: 401 })
  await assert.rejects(zenodo.handleDeposit(frame({ token: TOKEN, metadata: META }, 'x'), { fetch: bad }), /didn’t accept the access token/)
})

test('zenodo: the sandbox is a different site', async () => {
  const seen = []
  const fetch = async (url, init) => {
    seen.push(url)
    const J = (o) => new Response(JSON.stringify(o), { status: 200 })
    if (url.endsWith('/depositions')) return J({ id: 3, links: { bucket: 'https://sandbox.zenodo.org/api/files/s' } })
    if (url.endsWith('/publish')) return J({ doi: '10.5072/zenodo.3' })
    return J({})
  }
  const r = await zenodo.handleDeposit(frame({ token: TOKEN, sandbox: true, metadata: META }, 'x'), { fetch })
  assert.equal(r.sandbox, true)
  assert.ok(seen.every((u) => u.startsWith('https://sandbox.zenodo.org/')))
})

test('zenodo over HTTP: needs the write header; errors come back as JSON', async (t) => {
  const app = await new DemoApp({ size: 0 }).ready()
  const z = fakeZenodo()
  const server = createServer(app, { zenodoFetch: z.fetch })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }))
  const url = `http://127.0.0.1:${server.address().port}/api/zenodo/deposit`
  const body = frame({ token: TOKEN, metadata: META, filename: 'a.pdf' }, 'PDF')
  assert.equal((await fetch(url, { method: 'POST', body })).status, 403)
  const ok = await fetch(url, { method: 'POST', headers: { 'x-manual-reviews': '1' }, body })
  assert.equal(ok.status, 200)
  assert.equal((await ok.json()).doi, '10.5281/zenodo.9')
  const bad = await fetch(url, { method: 'POST', headers: { 'x-manual-reviews': '1' }, body: frame({ token: 'x', metadata: META }, 'PDF') })
  assert.equal(bad.status, 400)
  assert.match((await bad.json()).error, /access token/)
})
