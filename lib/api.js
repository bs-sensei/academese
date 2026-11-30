// The shelf's request handlers, independent of transport.
//
// The local web server (lib/server.js) and the desktop app's Bare worker
// (desktop/workers/shelf.mjs, via lib/rpc-host.js) both feed requests through
// here, so the browser and the desktop app run exactly the same logic.
// No Node or Bare built-ins: this file must load in both runtimes.
//
// A request is:  { method, path, params: { get(name) }, headers: { lower-case: value }, body: Uint8Array|null, text(): string }
// A response is: { status, headers, json } or { status, headers, body: Uint8Array }
import { Catalog } from './catalog.js'
import { readSingleEntry, formatEntry, summarize, generateEntry, parseBibtex, citeEntry, citationText } from './bibtex.js'

export const JSON_LIMIT = 64 * 1024
export const UPLOAD_LIMIT = 200 * 1024 * 1024
export const PREVIEW_LIMIT = 4 * 1024 * 1024
export const SIGNATURE_LIMIT = 64 * 1024
export const KEY_LIMIT = 1024 * 1024
export const TEMPLATE_LIMIT = 50 * 1024 * 1024

export const MIME = {
  pdf: 'application/pdf',
  txt: 'text/plain; charset=utf-8',
  md: 'text/plain; charset=utf-8',
  html: 'text/html; charset=utf-8',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  ico: 'image/x-icon',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  mjs: 'text/javascript; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  wasm: 'application/wasm',
  pfb: 'application/octet-stream',
  ttf: 'font/ttf',
  bcmap: 'application/octet-stream',
  icc: 'application/octet-stream',
  woff: 'font/woff',
  woff2: 'font/woff2'
}

// The page's security policy, shared by the web server and the desktop app.
export const PAGE_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:; img-src 'self' blob: data:; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'"

const PREVIEW_TYPES = { 'image/webp': 'webp', 'image/png': 'png', 'image/jpeg': 'jpg' }

// Plain-language versions of the gate's refusal reasons.
const REASONS = {
  'admin-only': 'Only the administrator can do that.',
  'editors-only': 'Only editors can do that.',
  'seeder-only': 'A seeder only keeps copies and vouches for the time.',
  'seeders-only': 'Only a seeder can do that.',
  'not-a-member': 'You are not a reviewer on this journal.',
  'file-not-published': 'That article is not in the journal.',
  'bad-text': 'Comments need between 1 and 2000 characters.',
  'bad-stars': 'Ratings are whole stars from 1 to 5.',
  'duplicate-id': 'That comment was already posted.',
  'not-author-or-admin': 'You can only hide your own comments.',
  'already-hidden': 'That comment is already hidden.',
  'no-such-comment': 'That comment no longer exists.',
  'already-member': 'That key is already on this journal.',
  'already-editor': 'That person is already an editor.',
  'is-admin': 'The administrator cannot be changed here.',
  'is-seeder': 'That key belongs to a seeder, which can’t be an editor.',
  'not-an-editor': 'That person is not an editor.',
  'not-editor-or-seeder': 'Only editors and seeders can help confirm the log.',
  'successor-not-editor': 'The successor must be one of your editors.',
  'deadman-needs-successor': 'Choose a successor before turning on the dead man’s switch.',
  'bad-days': 'The waiting period must be between 7 and 3650 days.',
  'bad-key': 'That is not a valid writer key. It should be 64 hexadecimal characters.',
  'bad-name': 'Give them a name.',
  'bad-path': 'That file name cannot be used.',
  'bad-date': 'Use a real date.',
  'bad-title': 'The title must be text.',
  'bad-submitter': 'The submitter must be a name.',
  'bad-preview': 'That preview could not be saved.',
  'bad-pages': 'The page count must be a whole number.',
  'no-such-file': 'That article is not in the journal.',
  'bad-size': 'The file size must be a whole number of bytes.',
  'bad-hash': 'The file’s fingerprint is not valid.',
  'bad-version': 'The file’s version is not valid.',
  'no-drive': 'Your copy hasn’t set up its drive yet. Wait a moment and try again.',
  'not-your-drive': 'Files can only be published from your own drive.',
  'drive-already-set': 'Your drive is already set up.',
  'drive-taken': 'That drive belongs to someone else.',
  'pending-exists': 'Another editor has already proposed a file at that name. Approve or turn it down first.',
  'no-such-proposal': 'That proposal is no longer waiting.',
  'hash-mismatch': 'That isn’t the exact file that was proposed.',
  'already-approved': 'You have already signed off on this. A different editor needs to approve it.',
  'proposer-not-editor': 'The editor who proposed this is no longer an editor, so it can’t be approved.',
  'not-live': 'That article isn’t live.',
  'already-live': 'That article is already live.',
  'bad-role': 'A signature is from an author, an editor or a peer reviewer.',
  'no-such-request': 'That review request no longer exists.',
  'bad-public-key': 'That is not an ASCII-armored OpenPGP public key (32 KB at most).',
  'bad-ts': 'That time is not valid.',
  'bad-fingerprint': 'That is not an OpenPGP fingerprint (40 or 64 hexadecimal characters).',
  'bad-signature-path': 'That signature could not be stored.',
  'bad-signer': 'Each signature needs the signer’s name.',
  'bad-email': 'That email address is not valid.',
  'bad-source': 'Say where the signer’s key came from.',
  'bad-created': 'The signature date is not valid.',
  'no-such-signature': 'That signature is no longer on this article.',
  'bad-bibtex': 'That BibTeX is too long (16 KB at most).',
  'bad-journal-title': 'The journal’s title can be 200 characters at most.',
  'bad-journal-description': 'The description can be 4000 characters at most.',
  'bad-journal-publisher': 'The publisher can be 200 characters at most.',
  'bad-journal-issn': 'An ISSN looks like 1234-567X: four digits, a hyphen, three digits and a digit or X.',
  'bad-journal-contact': 'The contact email address is not valid.',
  'bad-journal-license': 'Choose one of the listed licenses.',
  'bad-journal-peerReview': 'The peer review description can be 8000 characters at most.',
  'bad-journal-ethics': 'The ethics statement can be 8000 characters at most.',
  'bad-journal-zenodoCommunity': 'A Zenodo community identifier uses lower-case letters, digits, - and _ (it’s the last part of the community’s address).',
  'bad-journal-site': 'The public website setting is not valid.',
  'bad-journal-site-url': 'The website address should start with https:// (or http://).',
  'bad-template-id': 'That template could not be saved.',
  'bad-template-name': 'Give the template a name, such as “LaTeX article class”.',
  'bad-template-format': 'Choose what kind of template it is.',
  'bad-template-note': 'The note can be 1000 characters at most.',
  'bad-template-file': 'That file name can’t be used.',
  'bad-template-size': 'Templates can be 50 MB at most.',
  'too-many-templates': 'A journal can offer 60 templates at most. Remove one first.',
  'no-such-template': 'That template is no longer offered.'
}
export const explainReason = (r) => REASONS[r] || r

export class ApiError extends Error {
  constructor (status, message, extra = {}) { super(message); this.status = status; Object.assign(this, extra) }
}

/** One shelf's routes. lib/shelves.js runs one of these per shelf. */
export function createApi () {
  let app = null
  let catalog = null
  let offUpdate = null
  let pending = null
  const listeners = new Set()

  function emit (name) {
    for (const fn of listeners) {
      try { fn(name) } catch {}
    }
  }

  // Attach the shelf this API serves, once it is open.
  function attach (next) {
    if (offUpdate) offUpdate()
    if (pending) { clearTimeout(pending); pending = null }
    app = next
    catalog = new Catalog(() => app.files())
    offUpdate = app.onUpdate(() => {
      catalog.invalidate()
      if (pending) return
      pending = setTimeout(() => { pending = null; emit('update') }, 120)
    })
    emit('update')
  }

  function detach () {
    if (offUpdate) offUpdate()
    if (pending) clearTimeout(pending)
    offUpdate = null
    pending = null
  }

  function need () {
    if (!app) throw new ApiError(503, 'The journal is still opening.')
    return app
  }

  // Run a write and report if the gate refused it. Appends are applied locally,
  // so a refusal from *us* shows up in the reject log right away.
  async function gated (fn) {
    const a = need()
    const before = (await a.rejects()).length
    const result = await fn()
    // The change is already in this copy's log; catching up the view is quick,
    // but never let it hold the answer for long.
    await Promise.race([a.sync(), new Promise((resolve) => { const t = setTimeout(resolve, 15000); if (t.unref) t.unref() })])
    catalog.invalidate()
    const mine = (await a.rejects()).slice(before).filter((r) => r.from === a.writerKey)
    if (mine.length) {
      const reason = mine[mine.length - 1].reason
      throw new ApiError(409, explainReason(reason), { reason })
    }
    return result
  }

  async function route (req) {
    const P = req.params

    switch (`${req.method} ${req.path}`) {
      case 'GET /api/state': {
        const a = need()
        await catalog.ensure()
        const [info, members, pending, governance, journal] = await Promise.all([a.info(), a.members(), a.pending(), a.governance(), a.journal()])
        return json(200, {
          ...info,
          journal,
          total: catalog.total,
          members,
          pendingCount: pending.length,
          // How many editors must sign off on a new article right now.
          required: members.filter((m) => m.active && (m.role === 'admin' || m.role === 'editor')).length >= 2 ? 2 : 1,
          governance: { ...governance, now: Date.now() }
        })
      }

      case 'GET /api/files': {
        need()
        await catalog.ensure()
        return json(200, catalog.query({
          q: P.get('q') || '',
          year: P.get('year') || '',
          sort: P.get('sort') || 'newest',
          offset: P.get('offset') || 0,
          limit: P.get('limit') || 60
        }))
      }

      case 'GET /api/manual': {
        const a = need()
        const path = needParam(P, 'path')
        const file = await a.file(path)
        const info = await a.info()
        // Editors can open an article that was taken down, to restore it.
        if (!file || !(file.published || info.isEditor)) throw new ApiError(404, 'That article is not in the journal.')
        const comments = await a.comments(path, { includeHidden: info.isEditor })
        const mine = await a.myRating(path)
        const names = nameMap(await a.members())
        const revision = info.isEditor ? await a.pendingFile(path) : null
        return json(200, {
          file: { ...file, state: file.state || (file.published ? 'live' : 'revoked') },
          comments,
          myRating: mine ? mine.stars : null,
          bib: bibFor(file, a.key, (await a.journal()).title),
          approvedBy: (file.approvals || []).map((k) => names(k)),
          takenDownBy: file.takenDownBy ? names(file.takenDownBy) : null,
          restoreBy: (file.restoreBy || []).map((k) => names(k)),
          proposer: file.proposer ? { key: file.proposer, name: names(file.proposer) } : null,
          revision: revision ? describePending({ path, ...revision }, names) : null
        })
      }

      // Proposals waiting for sign-off. Only editors see them (members' copies
      // never download their files).
      case 'GET /api/pending': {
        const a = need()
        if (!(await a.isEditor())) return json(200, { pending: [] })
        const names = nameMap(await a.members())
        return json(200, { pending: (await a.pending()).map((p) => describePending(p, names)) })
      }

      // Articles taken down, for editors to review and restore.
      case 'GET /api/takedowns': {
        const a = need()
        if (!(await a.isEditor())) return json(200, { takedowns: [] })
        const names = nameMap(await a.members())
        const down = (await a.files({ includeUnpublished: true })).filter((f) => f.state === 'suspended' || f.state === 'revoked' || (!f.state && !f.published))
        return json(200, {
          takedowns: down.map((f) => ({
            path: f.path,
            title: f.title,
            state: f.state || 'revoked',
            takenDownBy: f.takenDownBy ? names(f.takenDownBy) : null,
            proposer: f.proposer ? { key: f.proposer, name: names(f.proposer) } : null,
            restoreBy: (f.restoreBy || []).map((k) => ({ key: k, name: names(k) }))
          }))
        })
      }

      // Everyone on the shelf, with their public key details and recent reviews.
      case 'GET /api/people': {
        const a = need()
        const [members, profiles, requests, files] = await Promise.all([a.members(), a.profiles(), a.requests(), a.files({ includeUnpublished: true })])
        const byFpr = new Map()
        for (const f of files) {
          for (const sig of f.signatures || []) {
            if (!byFpr.has(sig.fingerprint)) byFpr.set(sig.fingerprint, [])
            byFpr.get(sig.fingerprint).push({ path: f.path, title: f.title, seq: f.seq, role: sig.role || 'author' })
          }
        }
        const profileOf = new Map(profiles.map((p) => [p.writer, p]))
        const names = nameMap(members)
        return json(200, {
          fileSeq: files.reduce((n, f) => Math.max(n, f.seq || 0), 0),
          people: members.map((m) => {
            const p = profileOf.get(m.key)
            const signed = p ? (byFpr.get(p.fingerprint) || []) : []
            return {
              key: m.key,
              name: m.name,
              role: m.role,
              active: m.active,
              indexer: !!m.indexer,
              profile: p ? { fingerprint: p.fingerprint, name: p.name, email: p.email } : null,
              reviews: signed.filter((x) => x.role === 'reviewer').sort((x, y) => y.seq - x.seq),
              authored: signed.filter((x) => x.role === 'author').map((x) => x.path)
            }
          }),
          requests: requests.map((r) => ({ ...r, reviewerName: names(r.reviewer), byName: names(r.by) })).reverse()
        })
      }

      // A member's public key, as a .asc download.
      case 'GET /api/people/key': {
        const a = need()
        const writer = needParam(P, 'writer')
        const p = (await a.profiles()).find((x) => x.writer === writer)
        if (!p) throw new ApiError(404, 'That person hasn’t added a public key.')
        return bytes(200, utf8Encode(p.key), {
          'content-type': 'application/pgp-keys',
          'content-disposition': `attachment; filename="${p.fingerprint}.asc"`,
          'x-content-type-options': 'nosniff'
        })
      }

      case 'GET /api/preview': {
        const a = need()
        const path = needParam(P, 'path')
        const file = await a.file(path)
        if (!file || !file.preview) throw new ApiError(404, 'No stored preview.')
        const data = await a.readFile(file.preview, { drive: file.previewDrive || file.drive || null })
        const ext = file.preview.split('.').pop()
        return bytes(200, data, {
          'content-type': MIME[ext] || 'application/octet-stream',
          'x-content-type-options': 'nosniff',
          // The URL carries the preview path as ?v=, so a new preview is a new URL.
          'cache-control': P.get('v') ? 'private, max-age=31536000, immutable' : 'no-cache'
        })
      }

      case 'GET /api/rejects':
        return json(200, { rejects: (await need().rejects()).map((r) => ({ ...r, explained: explainReason(r.reason) })) })

      case 'GET /api/file': {
        const a = need()
        const path = needParam(P, 'path')
        // ?pending=1: a proposal's file, for editors reviewing it.
        const pendingFile = P.get('pending') === '1'
        if (pendingFile && !(await a.isEditor())) throw new ApiError(403, 'Only editors can open proposals.')
        const data = await a.readFile(path, { drive: P.get('drive') || null, pending: pendingFile })
        const name = path.split('/').pop()
        const ext = name.includes('.') ? name.split('.').pop().toLowerCase() : ''
        const inline = P.get('inline') === '1' && MIME[ext]
        const headers = {
          'content-type': inline ? MIME[ext] : 'application/octet-stream',
          'content-disposition': `${inline ? 'inline' : 'attachment'}; filename="${name.replace(/"/g, '')}"`,
          'x-content-type-options': 'nosniff'
        }
        // Files are untrusted: never let them run script on this origin (an
        // SVG can). PDFs are exempt because browsers refuse to render PDFs in
        // sandboxed documents; their viewer is isolated from the page anyway.
        if (ext !== 'pdf') headers['content-security-policy'] = "sandbox; default-src 'none'; img-src 'self'; style-src 'unsafe-inline'"
        return bytes(200, data, headers)
      }

      case 'POST /api/comment': {
        const { path, text } = readJson(req)
        return json(200, { id: await gated(() => need().comment(path, text)) })
      }

      case 'POST /api/rate': {
        const { path, stars } = readJson(req)
        await gated(() => need().rate(path, stars))
        return json(200, { ok: true })
      }

      case 'POST /api/hide': {
        const { author, id } = readJson(req)
        await gated(() => need().hideComment(author, id))
        return json(200, { ok: true })
      }

      case 'POST /api/members': {
        const { key, name } = readJson(req)
        await gated(() => need().addMember(cleanKey(key), name))
        return json(200, { ok: true })
      }

      case 'POST /api/editors': {
        const { key, name } = readJson(req)
        await gated(() => need().addEditor(cleanKey(key), name))
        return json(200, { ok: true })
      }

      case 'POST /api/editors/remove': {
        const { key } = readJson(req)
        await gated(() => need().removeEditor(key))
        return json(200, { ok: true })
      }

      case 'POST /api/seeders': {
        const { key, name } = readJson(req)
        await gated(() => need().addSeeder(cleanKey(key), name))
        return json(200, { ok: true })
      }

      case 'POST /api/indexers': {
        const { key, on } = readJson(req)
        await gated(() => need().setIndexer(key, on))
        return json(200, { ok: true })
      }

      // Templates for authors: everyone can list and download; editors manage them.
      case 'GET /api/templates': {
        const a = need()
        const names = nameMap(await a.members())
        return json(200, { templates: (await a.templates()).map((t) => describeTemplate(t, names)) })
      }

      case 'GET /api/template': {
        const a = need()
        const id = needParam(P, 'id')
        const t = await a.template(id)
        if (!t) throw new ApiError(404, 'That template is no longer offered.')
        let data
        try { data = await a.readTemplate(id) } catch (err) { throw new ApiError(404, err.message) }
        const name = t.file.split('/').pop()
        return bytes(200, data, {
          'content-type': 'application/octet-stream',
          'content-disposition': `attachment; filename="${name.replace(/"/g, '')}"`,
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff'
        })
      }

      // Body: the file. Headers: x-filename, and x-template (URI-encoded JSON:
      // { id?, name, format, note }); an id replaces that template.
      case 'POST /api/templates': {
        const a = need()
        if (!(await a.isEditor())) throw new ApiError(403, explainReason('editors-only'))
        let meta
        try { meta = JSON.parse(decodeURIComponent(req.headers['x-template'] || '')) } catch { throw new ApiError(400, 'The template’s details are missing.') }
        const filename = decodeURIComponent(req.headers['x-filename'] || '')
        if (!filename) throw new ApiError(400, 'Choose the template’s file.')
        const data = req.body || new Uint8Array(0)
        if (!data.byteLength) throw new ApiError(400, 'That file is empty.')
        if (data.byteLength > TEMPLATE_LIMIT) throw new ApiError(413, explainReason('bad-template-size'))
        if (meta.id && !(await a.template(String(meta.id)))) throw new ApiError(404, explainReason('no-such-template'))
        const id = await gated(() => a.addTemplate({
          id: meta.id ? String(meta.id) : null,
          name: typeof meta.name === 'string' ? meta.name : '',
          format: meta.format,
          note: typeof meta.note === 'string' ? meta.note : undefined,
          filename,
          data
        }))
        return json(200, { id })
      }

      case 'POST /api/templates/remove': {
        const { id } = readJson(req)
        await gated(() => need().removeTemplate(String(id || '')))
        return json(200, { ok: true })
      }

      // The journal's details, and how ready it is for indexes such as DOAJ.
      case 'GET /api/journal': {
        const a = need()
        const [journal, files] = await Promise.all([a.journal(), a.files()])
        return json(200, { journal, readiness: readiness(files) })
      }

      case 'POST /api/journal': {
        const body = readJson(req)
        const fields = {}
        for (const k of ['title', 'description', 'publisher', 'issn', 'contact', 'license', 'peerReview', 'ethics', 'zenodoCommunity']) {
          if (body[k] !== undefined) fields[k] = typeof body[k] === 'string' ? body[k] : String(body[k] ?? '')
        }
        if (body.site !== undefined) fields.site = { public: body.site && body.site.public === true, url: body.site && typeof body.site.url === 'string' ? body.site.url : '' }
        await gated(() => need().setJournal(fields))
        return json(200, { journal: await need().journal() })
      }

      case 'POST /api/succession': {
        const { successor, deadman, days } = readJson(req)
        await gated(() => need().setSuccession({ successor: successor || null, deadman: !!deadman, days: Number(days) || 60 }))
        return json(200, { ok: true })
      }

      case 'POST /api/handover': {
        const { to } = readJson(req)
        await gated(() => need().transferAdmin(to))
        return json(200, { ok: true })
      }

      // A member's own public key: they sign peer reviews with it, and the
      // name and email in it are how editors reach them.
      case 'POST /api/profile': {
        const b = readJson(req, KEY_LIMIT + 4096)
        if (!b.key) {
          await gated(() => need().setProfile({ key: '' }))
          return json(200, { ok: true })
        }
        const key = publicKeyText(b.key)
        if (key.length > 32 * 1024) throw new ApiError(413, 'That key is over 32 KB. Export it without photos: gpg --export --armor --export-options export-minimal <your email>')
        await gated(() => need().setProfile({ key, fingerprint: String(b.fingerprint || '').toUpperCase(), name: b.name, email: b.email || null }))
        return json(200, { ok: true })
      }

      case 'POST /api/requests': {
        const { reviewer, title } = readJson(req)
        await gated(() => need().requestReview(reviewer, title))
        return json(200, { ok: true })
      }

      case 'POST /api/requests/close': {
        const { id, outcome } = readJson(req)
        await gated(() => need().closeRequest(Number(id), outcome))
        return json(200, { ok: true })
      }

      case 'POST /api/approve': {
        const a = need()
        const { path, hash } = readJson(req)
        const p = await a.pendingFile(path)
        if (!p) throw new ApiError(404, explainReason('no-such-proposal'))
        await gated(() => a.approve(path, hash || p.hash))
        return json(200, { live: !!(await a.file(path)) && !(await a.pendingFile(path)) })
      }

      case 'POST /api/withdraw': {
        const { path } = readJson(req)
        await gated(() => need().withdraw(path))
        return json(200, { ok: true })
      }

      case 'POST /api/suspend': {
        const { path } = readJson(req)
        await gated(() => need().suspend(path))
        return json(200, { ok: true })
      }

      case 'POST /api/revoke': {
        const { path } = readJson(req)
        await gated(() => need().revoke(path))
        return json(200, { ok: true })
      }

      case 'POST /api/restore': {
        const a = need()
        const { path } = readJson(req)
        await gated(() => a.restore(path))
        const f = await a.file(path)
        return json(200, { live: !!(f && f.published) })
      }

      case 'POST /api/members/remove': {
        const { key } = readJson(req)
        await gated(() => need().removeMember(key))
        return json(200, { ok: true })
      }

      // Body: [preview image bytes][file bytes]. x-preview-length says where
      // the split is (0 = no preview). Keeps publishing to a single request.
      case 'POST /api/publish': {
        const a = need()
        const hdr = (n) => decodeURIComponent(req.headers[n] || '')
        const filename = hdr('x-filename')
        if (!filename) throw new ApiError(400, 'Choose a file to publish.')
        // Body: [preview image][BibTeX text][the file], lengths in headers.
        const previewLength = Number(req.headers['x-preview-length'] || 0)
        if (!Number.isInteger(previewLength) || previewLength < 0 || previewLength > PREVIEW_LIMIT) throw new ApiError(400, 'Bad preview length.')
        const bibLength = Number(req.headers['x-bibtex-length'] || 0)
        if (!Number.isInteger(bibLength) || bibLength < 0 || bibLength > MAX_BIBTEX_BYTES) throw new ApiError(400, 'That BibTeX is too long (16 KB at most).')
        const body = req.body || new Uint8Array(0)
        if (body.byteLength > UPLOAD_LIMIT + previewLength + bibLength) throw new ApiError(413, 'That file is too large.')
        const data = body.subarray(previewLength + bibLength)
        if (!data.byteLength) throw new ApiError(400, 'That file is empty.')
        const bib = bibLength ? normalizeBibtex(utf8Decode(body.subarray(previewLength, previewLength + bibLength))) : null
        const previewExt = PREVIEW_TYPES[req.headers['x-preview-type']]
        const preview = previewLength && previewExt ? body.subarray(0, previewLength) : null
        const path = await gated(() => a.publishData(filename, data, {
          // The entry's title is the article's title.
          title: bib ? bib.title : hdr('x-title'),
          bibtex: bib ? bib.text : undefined,
          preview,
          previewExt,
          pages: toPages(req.headers['x-pages'])
        }))
        // With other editors, it waits for a second sign-off.
        return json(200, { path, pending: !!(await a.pendingFile(path)) })
      }

      case 'POST /api/preview': {
        const a = need()
        const path = needParam(P, 'path')
        const ext = PREVIEW_TYPES[req.headers['content-type']]
        if (!ext) throw new ApiError(415, 'Previews must be WebP, PNG or JPEG.')
        const image = req.body || new Uint8Array(0)
        if (image.byteLength > PREVIEW_LIMIT) throw new ApiError(413, 'That preview is too large.')
        const file = await a.file(path)
        if (!file || !file.published) throw new ApiError(404, 'That article is not in the journal.')
        const preview = await gated(() => a.setPreview(path, image, ext, toPages(P.get('pages'))))
        return json(200, { preview })
      }

      // The owner's page has already checked the signature with OpenPGP.js;
      // here we only make sure we're storing a signature and a *public* key.
      case 'POST /api/signatures': {
        const a = need()
        if (!(await a.isEditor())) throw new ApiError(403, 'Only editors can add signatures.')
        const b = readJson(req, KEY_LIMIT + SIGNATURE_LIMIT + 8192)
        const signature = armored(b.signature, 'PGP SIGNATURE', SIGNATURE_LIMIT, 'signature')
        const key = publicKeyText(b.key)
        await gated(() => a.addSignature(b.path, {
          fingerprint: b.fingerprint, signature, key, signer: b.signer, email: b.email, source: b.source, created: b.created
        }, b.role || 'author'))
        return json(200, { ok: true })
      }

      case 'POST /api/signatures/remove': {
        const { path, fingerprint } = readJson(req)
        await gated(() => need().removeSignature(path, fingerprint))
        return json(200, { ok: true })
      }

      // Replace a stored key with a newer copy (e.g. after a keyserver check).
      // Not a log entry: keys live in the drive of the editor who added the
      // signature, and only they can write it.
      case 'POST /api/keys': {
        const a = need()
        if (!(await a.isEditor())) throw new ApiError(403, 'Only editors can update stored keys.')
        const b = readJson(req, KEY_LIMIT + 4096)
        const fpr = String(b.fingerprint || '').toUpperCase()
        if (!/^([0-9A-F]{40}|[0-9A-F]{64})$/.test(fpr)) throw new ApiError(400, explainReason('bad-fingerprint'))
        await a.updateKey(fpr, publicKeyText(b.key))
        return json(200, { ok: true })
      }

      case 'POST /api/update-file': {
        const { path, title, bibtex } = readJson(req)
        const bib = bibtex === undefined || bibtex === null ? null : normalizeBibtex(bibtex)
        await gated(() => need().updateFile(path, {
          title: bib ? bib.title : title, // the entry's title is the article's title
          bibtex: bib ? bib.text : undefined
        }))
        return json(200, { ok: true })
      }

      // Older pages: the administrator revokes, other editors suspend.
      case 'POST /api/unpublish': {
        const a = need()
        const { path } = readJson(req)
        await gated(async () => (await a.isAdmin()) ? a.revoke(path) : a.suspend(path))
        return json(200, { ok: true })
      }

      default:
        throw new ApiError(404, 'Not found')
    }
  }

  async function handle (req) {
    try {
      return await route(req)
    } catch (err) {
      const status = err.status || (/Not a writer/.test(err.message) ? 403 : 500)
      return json(status, { error: err.message, reason: err.reason })
    }
  }

  return {
    handle,
    attach,
    detach,
    get app () { return app },
    onEvent (fn) { listeners.add(fn); return () => listeners.delete(fn) },
    emit
  }
}

const cleanKey = (k) => String(k || '').trim().toLowerCase()

// key -> display name, for the people involved in an article.
function nameMap (members) {
  const m = new Map(members.map((x) => [x.key, x.name]))
  return (key) => m.get(key) || key.slice(0, 8) + '…'
}

function describeTemplate (t, names) {
  return { id: t.id, name: t.name, format: t.format, note: t.note || '', file: t.file.split('/').pop(), size: t.size, hash: t.hash, addedBy: names(t.addedBy) }
}

function describePending (p, names) {
  const entry = p.bibtex ? parseBibtex(p.bibtex).entries[0] : null
  return {
    path: p.path,
    title: p.title,
    size: p.size,
    hash: p.hash || null,
    required: p.required,
    proposer: { key: p.proposer, name: names(p.proposer) },
    approvals: p.approvals.map((k) => ({ key: k, name: names(k) })),
    authors: entry ? summarize(entry).authors : [],
    citation: entry ? citationText(citeEntry(entry)) : null
  }
}

const MAX_BIBTEX_BYTES = 64 * 1024 // UTF-8 bytes; the text limit (16K characters) is checked when read

// The editor's BibTeX: exactly one readable entry with a title, stored tidily
// formatted. Returns { text, title }.
function normalizeBibtex (text) {
  if (typeof text !== 'string') throw new ApiError(400, 'BibTeX must be text.')
  if (!text.trim()) throw new ApiError(400, 'Each article needs a BibTeX entry.')
  const { entry, error } = readSingleEntry(text)
  if (!entry) throw new ApiError(400, error)
  const title = summarize(entry).title.trim()
  if (!title) throw new ApiError(400, 'The BibTeX entry needs a title.')
  return { text: formatEntry(entry), title: title.slice(0, 200) }
}

const shelfIdOf = (key) => String(key || '').slice(0, 8).toUpperCase().replace(/^(.{4})/, '$1-')

// What the page shows and copies: the stored entry, or for manuals published
// before BibTeX, one generated from the title, signers and shelf location.
// `citation` is the entry rendered in the shelf's citation style.
export function bibFor (file, shelfKey, journalTitle = '') {
  if (file.bibtex) {
    const entry = parseBibtex(file.bibtex).entries[0]
    if (entry) return { entry: file.bibtex, generated: false, summary: summarize(entry), citation: citeEntry(entry), citationText: citationText(citeEntry(entry)) }
  }
  const sigs = [...(file.signatures || [])].sort((a, b) => (a.created ?? Infinity) - (b.created ?? Infinity) || a.signer.localeCompare(b.signer))
  const text = generateEntry(file, sigs.map((s) => s.signer), shelfIdOf(shelfKey), journalTitle)
  const entry = parseBibtex(text).entries[0]
  return { entry: text, generated: true, summary: summarize(entry), citation: citeEntry(entry), citationText: citationText(citeEntry(entry)) }
}

// UTF-8 without TextEncoder/TextDecoder, which the desktop app's Bare worker
// doesn't have. Uses them where they exist (Node, browsers).
export function utf8Encode (str) {
  if (typeof TextEncoder === 'function') return new TextEncoder().encode(str)
  const bin = unescape(encodeURIComponent(String(str)))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}
export function utf8Decode (u8) {
  if (typeof TextDecoder === 'function') return new TextDecoder().decode(u8)
  let bin = ''
  for (let i = 0; i < u8.length; i += 8192) bin += String.fromCharCode.apply(null, u8.subarray(i, i + 8192))
  try {
    return decodeURIComponent(escape(bin))
  } catch {
    throw new ApiError(400, 'That BibTeX is not valid UTF-8 text.')
  }
}

function json (status, body) {
  return { status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }, json: body }
}

// What indexes look at in the articles themselves: how many there are, how
// many have an abstract (Google Scholar skips pages without one), and since when.
export function readiness (files) {
  let withAbstract = 0
  let firstYear = null
  for (const f of files) {
    const entry = f.bibtex ? parseBibtex(f.bibtex).entries[0] : null
    if (entry && String(entry.fields.abstract || '').trim()) withAbstract++
    const y = Number(f.year)
    if (y && (!firstYear || y < firstYear)) firstYear = y
  }
  return { articles: files.length, withAbstract, firstYear }
}

function bytes (status, body, headers) {
  return { status, headers, body }
}

function toPages (v) {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

function needParam (params, name) {
  const v = params.get(name)
  if (!v) throw new ApiError(400, `Missing ?${name}=`)
  return v
}

function armored (text, label, limit, what) {
  const t = typeof text === 'string' ? text.trim() : ''
  if (!t.startsWith(`-----BEGIN ${label}-----`) || !t.includes(`-----END ${label}-----`)) {
    throw new ApiError(400, `That ${what} is not in ASCII-armored OpenPGP format.`)
  }
  if (t.length > limit) throw new ApiError(413, `That ${what} is too large.`)
  return t + '\n'
}

// Never store anything that could contain secret key material.
function publicKeyText (text) {
  if (typeof text === 'string' && /PRIVATE KEY BLOCK/.test(text)) {
    throw new ApiError(400, 'That is a private key. Only the signer’s public key should be shared.')
  }
  return armored(text, 'PGP PUBLIC KEY BLOCK', KEY_LIMIT, 'public key')
}

function readJson (req, limit = JSON_LIMIT) {
  if (!String(req.headers['content-type'] || '').startsWith('application/json')) {
    throw new ApiError(415, 'Expected JSON.')
  }
  if (req.body && req.body.byteLength > limit) throw new ApiError(413, 'Request too large.')
  try {
    return JSON.parse(req.text() || '{}')
  } catch {
    throw new ApiError(400, 'Malformed JSON.')
  }
}
