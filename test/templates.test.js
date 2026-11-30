// Templates for authors: editors offer them, everyone downloads them.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from '../lib/server.js'
import { DemoApp } from '../lib/demo-app.js'
import { templateFileName } from '../lib/protocol.js'

async function start (as = 'owner') {
  const app = await new DemoApp({ as, size: 0 }).ready()
  const server = createServer(app)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const root = `http://127.0.0.1:${server.address().port}`
  const base = `${root}/api/s/${app.key.slice(0, 16)}`
  const upload = (meta, name, body, headers = { 'x-manual-reviews': '1' }) => fetch(base + '/templates', {
    method: 'POST', headers: { ...headers, 'x-filename': encodeURIComponent(name), 'x-template': encodeURIComponent(JSON.stringify(meta)) }, body
  })
  return { app, root, base, upload, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve) }) }
}

test('file names are made safe and keep their extension', () => {
  assert.equal(templateFileName('C:\\Users\\me\\Jörnal Template (v2).docx'), 'Jornal Template -v2-.docx')
  assert.equal(templateFileName('../../.hidden.tex'), 'hidden.tex')
  assert.equal(templateFileName(''), 'template')
  assert.equal(templateFileName('a'.repeat(200) + '.zip').length, 120)
  assert.ok(templateFileName('a'.repeat(200) + '.zip').endsWith('.zip'))
})

test('editors add, replace and remove templates; everyone lists and downloads them', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const list0 = (await (await fetch(s.base + '/templates')).json()).templates
  assert.deepEqual(list0.map((x) => x.format), ['latex', 'markdown']) // the demo's two

  const r = await s.upload({ name: 'Word article', format: 'word', note: 'Use the styles, not direct formatting.' }, 'Article Template.docx', 'DOCX-BYTES')
  assert.equal(r.status, 200)
  const { id } = await r.json()
  const list = (await (await fetch(s.base + '/templates')).json()).templates
  assert.deepEqual(list.map((x) => x.format), ['latex', 'word', 'markdown']) // in format order
  const word = list.find((x) => x.id === id)
  assert.equal(word.file, 'Article Template.docx')
  assert.equal(word.addedBy, 'Sam')
  assert.equal(word.size, 10)

  const dl = await fetch(`${s.base}/template?id=${id}`)
  assert.equal(dl.status, 200)
  assert.equal(await dl.text(), 'DOCX-BYTES')
  assert.match(dl.headers.get('content-disposition'), /attachment; filename="Article Template.docx"/)

  // Replace: same id, name kept from the form, new file.
  assert.equal((await s.upload({ id, name: 'Word article', format: 'word' }, 'v2.docx', 'NEW')).status, 200)
  assert.equal(await (await fetch(`${s.base}/template?id=${id}`)).text(), 'NEW')
  assert.equal((await s.app.template(id)).note, 'Use the styles, not direct formatting.') // note kept when not sent

  const rm = await fetch(s.base + '/templates/remove', { method: 'POST', headers: { 'content-type': 'application/json', 'x-manual-reviews': '1' }, body: JSON.stringify({ id }) })
  assert.equal(rm.status, 200)
  assert.equal((await fetch(`${s.base}/template?id=${id}`)).status, 404)

  // Listed under the journal on Your journals.
  const shelves = (await (await fetch(s.root + '/api/shelves')).json()).shelves
  assert.deepEqual(shelves[0].templates.map((x) => x.file), ['repair-article.tex', 'repair-article.md'])
})

test('templates: checked by the gate', async (t) => {
  const s = await start('owner'); t.after(s.close)
  const bad = async (meta, reason) => {
    const r = await s.upload(meta, 'x.tex', 'X')
    assert.equal(r.status, 409, JSON.stringify(meta))
    assert.equal((await r.json()).reason, reason)
  }
  await bad({ name: '', format: 'latex' }, 'bad-template-name')
  await bad({ name: 'X', format: 'pdfmagic' }, 'bad-template-format')
  await bad({ name: 'X', format: 'latex', note: 'n'.repeat(1001) }, 'bad-template-note')
  assert.equal((await s.upload({ id: 'nope', name: 'X', format: 'latex' }, 'x.tex', 'X')).status, 404)
  assert.equal((await s.upload({ name: 'X', format: 'latex' }, 'x.tex', 'X', {})).status, 403) // no write header

  // A forged file path, straight to the gate.
  await s.app.append({ type: 'set-template', id: 'evil', name: 'X', format: 'latex', file: '/manuals/dishwasher-dw450.pdf', hash: 'a'.repeat(64), size: 1 })
  assert.equal((await s.app.rejects()).at(-1).reason, 'bad-template-file')
})

test('templates: reviewers can download but not change them', async (t) => {
  const s = await start('priya'); t.after(s.close)
  assert.equal(await (await fetch(`${s.base}/template?id=latex01`)).text().then((x) => x.startsWith('\\documentclass')), true)
  const r = await s.upload({ name: 'Mine', format: 'latex' }, 'x.tex', 'X')
  assert.equal(r.status, 403)
  await s.app.append({ type: 'remove-template', id: 'latex01' })
  assert.equal((await s.app.rejects()).at(-1).reason, 'editors-only')
  assert.ok(await s.app.template('latex01'))
})
