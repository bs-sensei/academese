// A journal's public website, as static files.
//
// A seeder started with --site (seed.js) builds this for every journal whose
// administrator turned on "Publish this journal as a public website", and
// rebuilds it whenever the journal changes. It's plain HTML, so any web
// server or static host (GitHub Pages, Netlify, a VPS with Caddy) can serve it.
//
// What it contains, following Google Scholar's inclusion guidelines:
//   index.html                    every live article, newest volume first (one simple link each)
//   about.html                    aims and scope, editorial board, peer review, ethics, license, ISSN
//   articles/<n>/index.html       one page per article: title, authors, abstract, PDF link, citation,
//                                 with Highwire Press <meta name="citation_..."> tags for indexers
//   articles/<n>/<file>.pdf       the approved file, byte for byte
//   articles/<n>/cite.bib         its BibTeX entry
//   sitemap.xml, robots.txt       when the website's address is set
//   style.css, assets/fonts/      the journal's look (the app's own typefaces)
//
// <n> is the article's number in the journal, which never changes, so links stay put.
// Taken-down articles are simply absent. Bare-safe: no runtime built-ins.
import { parseBibtex, fieldText, authorParts, summarize, citeEntry, citationText, entryYear, entryMonth, withField } from './bibtex.js'
import { bibFor } from './api.js'

export const FONT_FILES = [
  'CrimsonText-Regular.woff', 'CrimsonText-Italic.woff', 'CrimsonText-SemiBold.woff',
  'SourceSans3-Variable.woff', 'OFL-CrimsonText.txt', 'OFL-SourceSans3.txt'
]

const LICENSES = {
  'CC-BY-4.0': ['CC BY 4.0', 'https://creativecommons.org/licenses/by/4.0/'],
  'CC-BY-SA-4.0': ['CC BY-SA 4.0', 'https://creativecommons.org/licenses/by-sa/4.0/'],
  'CC-BY-NC-4.0': ['CC BY-NC 4.0', 'https://creativecommons.org/licenses/by-nc/4.0/'],
  'CC-BY-NC-SA-4.0': ['CC BY-NC-SA 4.0', 'https://creativecommons.org/licenses/by-nc-sa/4.0/'],
  'CC-BY-ND-4.0': ['CC BY-ND 4.0', 'https://creativecommons.org/licenses/by-nd/4.0/'],
  'CC-BY-NC-ND-4.0': ['CC BY-NC-ND 4.0', 'https://creativecommons.org/licenses/by-nc-nd/4.0/'],
  'CC0-1.0': ['CC0 1.0', 'https://creativecommons.org/publicdomain/zero/1.0/'],
  'all-rights-reserved': ['All rights reserved', null]
}
export const licenseInfo = (id) => LICENSES[id] ? { name: LICENSES[id][0], url: LICENSES[id][1] } : null

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']

/**
 * Plan the website for one journal.
 * @param {object} app  an open journal (ReviewApp or DemoApp)
 * @param {object} [o]
 * @param {Set<string>} [o.exclude]  article paths to leave out (their bytes aren't here yet)
 * @param {number} [o.now]
 * @returns {Promise<{ public: boolean, journal: object, pages: Map<string,string>,
 *   files: Array<{ out: string, path: string, hash: string|null, size: number|null }>,
 *   assets: string[], warnings: string[] }>}
 *   pages: output path -> text; files: article bytes to copy from the journal;
 *   assets: font files to copy from ui/vendor/fonts into assets/fonts/.
 */
export async function buildSite (app, { exclude = new Set(), now = Date.now() } = {}) {
  const journal = await app.journal()
  const out = { public: !!(journal.site && journal.site.public), journal, pages: new Map(), files: [], assets: [], warnings: [] }
  if (!out.public) return out

  const base = (journal.site.url || '').replace(/\/+$/, '')
  if (!base) out.warnings.push('The website address isn’t set (Editorial office → Journal details), so there is no sitemap and links in the pages are relative. Google Scholar wants absolute links.')
  const title = journal.title || 'Untitled journal'
  if (!journal.title) out.warnings.push('The journal has no title yet (Editorial office → Journal details).')

  const files = (await app.files()).filter((f) => f.published && !exclude.has(f.path))
  const articles = files.map((f) => describe(f, app.key, journal, base)).sort(newestFirst)
  const bare = articles.filter((a) => !a.abstract)
  if (bare.length) {
    const named = bare.slice(0, 3).map((a) => `“${a.title}”`).join(', ') + (bare.length > 3 ? ` and ${bare.length - 3} more` : '')
    out.warnings.push(`${bare.length} of ${articles.length} articles have no abstract in their BibTeX (${named}); Google Scholar may leave those out.`)
  }

  const ctx = { journal, title, base, board: await board(app), now }
  out.pages.set('index.html', indexPage(ctx, articles))
  out.pages.set('about.html', aboutPage(ctx))
  out.pages.set('style.css', STYLE)
  for (const a of articles) {
    out.pages.set(`articles/${a.seq}/index.html`, articlePage(ctx, a))
    out.pages.set(`articles/${a.seq}/cite.bib`, a.bibtex)
    out.files.push({ out: `articles/${a.seq}/${a.fileName}`, path: a.path, hash: a.hash, size: a.size })
  }
  if (base) {
    out.pages.set('sitemap.xml', sitemap(base, articles))
    out.pages.set('robots.txt', `User-agent: *\nAllow: /\n\nSitemap: ${base}/sitemap.xml\n`)
  } else {
    out.pages.set('robots.txt', 'User-agent: *\nAllow: /\n')
  }
  out.assets = FONT_FILES.slice()
  return out
}

// ---- articles -------------------------------------------------------------------

function describe (f, journalKey, journal, base) {
  const bib = bibFor(f, journalKey, journal.title)
  let entry = parseBibtex(bib.entry).entries[0]
  // The public entry names the journal, so a reference manager files it right.
  let bibtex = bib.entry
  if (entry && !entry.fields.journal && journal.title && entry.type === 'article') {
    bibtex = withField(bib.entry, 'journal', protectText(journal.title)) || bib.entry
    entry = parseBibtex(bibtex).entries[0]
  }
  const s = summarize(entry)
  const year = entryYear(entry) || (f.year ? Number(f.year) : null)
  const month = entryMonth(entry) || 0
  const day = Number(fieldText(entry, 'day')) || 0
  const pages = fieldText(entry, 'pages')
  const [firstPage, lastPage] = pages ? pages.split(/\s*[-–—]+\s*/) : []
  const fileName = (String(f.path).split('/').pop() || 'article').replace(/[^A-Za-z0-9._-]/g, '-')
  const rel = `articles/${f.seq}/`
  return {
    path: f.path,
    seq: f.seq,
    hash: f.hash || null,
    size: f.size ?? null,
    fileName,
    isPdf: /\.pdf$/i.test(fileName),
    title: s.title || f.title || fileName,
    authors: authorParts(entry.fields.author || ''),
    authorNames: s.authors.filter((n) => n !== 'et al.'),
    abstract: fieldText(entry, 'abstract').trim(),
    keywords: fieldText(entry, 'keywords').split(/\s*[;,]\s*/).filter(Boolean),
    doi: fieldText(entry, 'doi').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '').trim(),
    year,
    month,
    day,
    volume: fieldText(entry, 'volume') || (year ? String(year) : ''),
    issue: fieldText(entry, 'number'),
    firstPage: firstPage || '',
    lastPage: lastPage || '',
    publisher: fieldText(entry, 'publisher') || journal.publisher || '',
    citation: citationText(citeEntry(entry)),
    bibtex,
    rel,
    url: base ? `${base}/${rel}` : null,
    fileUrl: base ? `${base}/${rel}${fileName}` : null
  }
}

const newestFirst = (a, b) => (b.year || 0) - (a.year || 0) || (b.month || 0) - (a.month || 0) || b.seq - a.seq

// Braces keep capitals and special characters as written.
const protectText = (s) => '{' + String(s).replace(/([\\{}&%$#_])/g, (m) => (m === '{' || m === '}' ? '' : '\\' + m)) + '}'

// The administrator and editors, by the names on their public keys if they have one.
async function board (app) {
  const [members, profiles] = await Promise.all([app.members(), typeof app.profiles === 'function' ? app.profiles() : []])
  const named = new Map(profiles.map((p) => [p.writer, p.name]))
  const people = members.filter((m) => m.active && (m.role === 'admin' || m.role === 'editor'))
  return people
    .map((m) => ({ name: named.get(m.key) || m.name, role: m.role === 'admin' ? 'Managing editor' : 'Editor' }))
    .sort((a, b) => (a.role === b.role ? a.name.localeCompare(b.name) : a.role === 'Managing editor' ? -1 : 1))
}

// ---- pages ------------------------------------------------------------------------

function indexPage (ctx, articles) {
  const { journal } = ctx
  const volumes = new Map()
  for (const a of articles) {
    const v = a.volume || 'Other articles'
    if (!volumes.has(v)) volumes.set(v, [])
    volumes.get(v).push(a)
  }
  const list = articles.length
    ? [...volumes].map(([v, items]) => `
    <section class="volume" aria-labelledby="vol-${attr(slug(v))}">
      <h2 id="vol-${attr(slug(v))}">${/^\d+$/.test(v) ? `Volume ${esc(v)}` : esc(v)}</h2>
      <ol class="articles">${items.map((a) => `
        <li>
          <a class="title" href="${attr(a.rel)}">${esc(a.title)}</a>
          ${a.authorNames.length ? `<p class="authors">${esc(joinNames(a.authorNames))}</p>` : ''}
          <p class="meta">Article ${a.seq}${a.month ? `, ${MONTHS[a.month - 1]} ${a.year}` : ''}${a.doi ? ` <span class="sep">/</span> <a href="https://doi.org/${attr(a.doi)}">doi:${esc(a.doi)}</a>` : ''}</p>
        </li>`).join('')}
      </ol>
    </section>`).join('')
    : '\n    <p class="empty">No articles have been published yet.</p>'
  return layout(ctx, {
    pageTitle: ctx.title,
    root: '',
    canonical: ctx.base ? ctx.base + '/' : null,
    description: journal.description,
    main: `
    <div class="intro">
      ${journal.description ? `<p class="scope">${esc(firstParagraph(journal.description))}</p>` : ''}
      <p><a href="about.html">About the journal</a></p>
    </div>${list}`
  })
}

function aboutPage (ctx) {
  const { journal, board } = ctx
  const lic = licenseInfo(journal.license)
  const block = (heading, text) => text ? `
    <section>
      <h2>${esc(heading)}</h2>
      ${paragraphs(text)}
    </section>` : ''
  const facts = [
    journal.issn && ['ISSN', `${esc(journal.issn)} (online)`],
    journal.publisher && ['Publisher', esc(journal.publisher)],
    journal.contact && ['Contact', `<a href="mailto:${attr(journal.contact)}">${esc(journal.contact)}</a>`],
    lic && ['License', lic.url ? `Articles are published under <a href="${attr(lic.url)}" rel="license">${esc(lic.name)}</a>.` : esc(lic.name) + '.'],
    ['Fees', 'There is no charge to publish or to read.']
  ].filter(Boolean)
  return layout(ctx, {
    pageTitle: `About · ${ctx.title}`,
    root: '',
    canonical: ctx.base ? ctx.base + '/about.html' : null,
    description: journal.description,
    main: `
    <article class="about">
      <h1 class="page-title">About the journal</h1>${block('Aims and scope', journal.description)}
      <section>
        <h2>Editorial board</h2>
        ${board.length ? `<ul class="board">${board.map((p) => `<li><span>${esc(p.name)}</span> <small>${esc(p.role)}</small></li>`).join('')}</ul>` : '<p>To be announced.</p>'}
      </section>${block('Peer review', journal.peerReview)}${block('Publication ethics', journal.ethics)}
      <section>
        <h2>Publishing details</h2>
        <dl class="facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${v}</dd>`).join('')}</dl>
      </section>
      <section>
        <h2>How this journal is published</h2>
        <p>The journal is run with Academese: the editors and readers keep its articles on their own computers and share them with each other directly, and this website is a public copy. Every article went live only after its editors signed off on the exact file you can download here.</p>
      </section>
    </article>`
  })
}

function articlePage (ctx, a) {
  const { journal } = ctx
  const lic = licenseInfo(journal.license)
  const date = a.year ? [a.year, a.month ? String(a.month).padStart(2, '0') : null, a.month && a.day ? String(a.day).padStart(2, '0') : null].filter(Boolean).join('/') : ''
  const meta = [
    ['citation_title', a.title],
    ...a.authors.map((p) => ['citation_author', p.name || `${p.family}, ${p.given}`]),
    date && ['citation_publication_date', date],
    ['citation_journal_title', ctx.title],
    journal.issn && ['citation_issn', journal.issn],
    a.publisher && ['citation_publisher', a.publisher],
    a.volume && ['citation_volume', a.volume],
    a.issue && ['citation_issue', a.issue],
    a.firstPage && ['citation_firstpage', a.firstPage],
    a.lastPage && ['citation_lastpage', a.lastPage],
    a.doi && ['citation_doi', a.doi],
    ...a.keywords.map((k) => ['citation_keywords', k]),
    a.isPdf && ['citation_pdf_url', a.fileUrl || a.fileName],
    a.url && ['citation_abstract_html_url', a.url],
    ['DC.title', a.title],
    ...a.authorNames.map((n) => ['DC.creator', n]),
    date && ['DC.date', date.replace(/\//g, '-')],
    a.doi && ['DC.identifier', 'doi:' + a.doi],
    lic && lic.url && ['DC.rights', lic.url]
  ].filter(Boolean)
  const when = a.year ? (a.month ? `${a.day ? a.day + ' ' : ''}${MONTHS[a.month - 1]} ${a.year}` : String(a.year)) : ''
  const kind = a.isPdf ? 'PDF' : (a.fileName.split('.').pop() || 'file').toUpperCase()
  return layout(ctx, {
    pageTitle: `${a.title} · ${ctx.title}`,
    root: '../../',
    canonical: a.url,
    description: a.abstract ? firstParagraph(a.abstract).slice(0, 300) : null,
    head: meta.map(([k, v]) => `\n  <meta name="${k}" content="${attr(v)}">`).join(''),
    main: `
    <article class="paper">
      <p class="kicker">${a.volume ? `Volume ${esc(a.volume)}${a.issue ? `, issue ${esc(a.issue)}` : ''}, ` : ''}Article ${a.seq}</p>
      <h1>${esc(a.title)}</h1>
      ${a.authorNames.length ? `<p class="authors">${esc(joinNames(a.authorNames))}</p>` : ''}
      ${when ? `<p class="meta">Published ${esc(when)}${a.doi ? ` <span class="sep">/</span> <a href="https://doi.org/${attr(a.doi)}">https://doi.org/${esc(a.doi)}</a>` : ''}</p>` : a.doi ? `<p class="meta"><a href="https://doi.org/${attr(a.doi)}">https://doi.org/${esc(a.doi)}</a></p>` : ''}
      <p class="get"><a class="download" href="${attr(a.fileName)}">Download ${kind}${a.size ? ` <small>${fmtSize(a.size)}</small>` : ''}</a></p>
      ${a.abstract ? `
      <section class="abstract">
        <h2>Abstract</h2>
        ${paragraphs(a.abstract)}
      </section>` : ''}
      ${a.keywords.length ? `<p class="keywords"><b>Keywords</b> ${a.keywords.map(esc).join(', ')}</p>` : ''}
      <section class="cite">
        <h2>Cite this article</h2>
        <p>${esc(a.citation)}</p>
        <p><a href="cite.bib" download="${attr(slug(a.title).slice(0, 60) || 'article')}.bib">BibTeX</a></p>
      </section>
      ${lic ? `<p class="license">${lic.url ? `This article is published under <a href="${attr(lic.url)}" rel="license">${esc(lic.name)}</a>.` : esc(lic.name) + '.'}</p>` : ''}
    </article>`
  })
}

function layout (ctx, { pageTitle, root, canonical, description, head = '', main }) {
  const { journal } = ctx
  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${esc(pageTitle)}</title>${description ? `\n  <meta name="description" content="${attr(firstParagraph(description).slice(0, 300))}">` : ''}${canonical ? `\n  <link rel="canonical" href="${attr(canonical)}">` : ''}
  <link rel="stylesheet" href="${root}style.css">${head}
</head>
<body>
  <header class="masthead">
    <a class="journal" href="${root || './'}">${esc(ctx.title)}</a>
    <nav><a href="${root || './'}">Articles</a> <a href="${root}about.html">About</a></nav>
  </header>
  <main>${main}
  </main>
  <footer>
    <p>${esc(ctx.title)}${journal.issn ? `. ISSN ${esc(journal.issn)}` : ''}${journal.publisher ? `. Published by ${esc(journal.publisher)}` : ''}.</p>
    <p>Kept by its editors and readers with Academese, peer to peer.</p>
  </footer>
</body>
</html>
`
}

function sitemap (base, articles) {
  const urls = [base + '/', base + '/about.html', ...articles.flatMap((a) => [a.url, ...(a.isPdf ? [a.fileUrl] : [])])]
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls.map((u) => `  <url><loc>${esc(u)}</loc></url>`).join('\n')}
</urlset>
`
}

// ---- text -------------------------------------------------------------------------

function esc (s) {
  return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]))
}
const attr = esc
const slug = (s) => String(s).normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')
const firstParagraph = (s) => String(s).trim().split(/\n\s*\n/)[0].replace(/\s+/g, ' ')
const paragraphs = (s) => String(s).trim().split(/\n\s*\n/).map((p) => `<p>${esc(p.replace(/\s+/g, ' '))}</p>`).join('\n      ')
function joinNames (names) {
  if (names.length <= 2) return names.join(' and ')
  return names.slice(0, -1).join(', ') + ', and ' + names[names.length - 1]
}
function fmtSize (n) {
  if (n < 1024) return `${n} bytes`
  if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`
  return `${(n / 1024 / 1024).toFixed(1)} MB`
}

// The journal's look, shared with the app: Crimson Text for reading, Source
// Sans 3 for the furniture, one blue for links. Follows the reader's dark mode.
const STYLE = `@font-face { font-family: 'Crimson Text'; src: url(assets/fonts/CrimsonText-Regular.woff) format('woff'); font-weight: 400; font-display: swap; }
@font-face { font-family: 'Crimson Text'; src: url(assets/fonts/CrimsonText-Italic.woff) format('woff'); font-weight: 400; font-style: italic; font-display: swap; }
@font-face { font-family: 'Crimson Text'; src: url(assets/fonts/CrimsonText-SemiBold.woff) format('woff'); font-weight: 600; font-display: swap; }
@font-face { font-family: 'Source Sans 3'; src: url(assets/fonts/SourceSans3-Variable.woff) format('woff'); font-weight: 200 900; font-display: swap; }
:root {
  --paper: #FFFFFF; --ink: #1B1F24; --ink-soft: #59616B; --rule: #D4D8DE; --wash: #F4F5F7;
  --accent: #1F4C8A; --accent-hover: #173B6C;
  --serif: 'Crimson Text', 'Iowan Old Style', Charter, Georgia, serif;
  --sans: 'Source Sans 3', 'Segoe UI', system-ui, -apple-system, sans-serif;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root { --paper: #15181C; --ink: #E6E8EB; --ink-soft: #A3ABB5; --rule: #343A42; --wash: #1D2126; --accent: #8AB4F0; --accent-hover: #B3CDF5; }
}
* { box-sizing: border-box; }
html { background: var(--paper); color: var(--ink); }
body { margin: 0 auto; max-width: 46rem; padding: 0 1.25rem; font: 1.1875rem/1.55 var(--serif); }
a { color: var(--accent); text-underline-offset: 3px; text-decoration-thickness: 1px; }
a:hover { color: var(--accent-hover); }
a:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
.masthead { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: baseline; gap: .5rem 1.5rem; padding: 2.75rem 0 1rem; border-bottom: 2px solid var(--ink); }
.journal { font: 600 2rem/1.1 var(--serif); color: var(--ink); text-decoration: none; letter-spacing: -.005em; }
.masthead nav { display: flex; gap: 1.25rem; font: 500 .95rem/1 var(--sans); }
.masthead nav a { color: var(--ink-soft); text-decoration: none; }
.masthead nav a:hover { color: var(--accent); }
main { padding: 1.5rem 0 3rem; }
.intro { border-bottom: 1px solid var(--rule); padding-bottom: 1.25rem; }
.scope { font-size: 1.3rem; line-height: 1.45; margin: 0 0 .5rem; }
.intro p:last-child { margin: 0; font: .95rem/1.4 var(--sans); }
.volume h2 { font: 600 .95rem/1 var(--sans); color: var(--accent); margin: 2.25rem 0 .25rem; font-variant-numeric: lining-nums; }
.articles { list-style: none; margin: 0; padding: 0; }
.articles li { padding: .85rem 0; border-bottom: 1px solid var(--rule); }
.articles .title { font-size: 1.3rem; line-height: 1.3; font-weight: 600; text-decoration: none; color: var(--ink); }
.articles .title:hover { color: var(--accent); text-decoration: underline; }
.authors { margin: .2rem 0 0; }
.meta, .keywords, .license, footer, .facts, .board small { font: .9rem/1.45 var(--sans); color: var(--ink-soft); }
.meta { margin: .25rem 0 0; }
.sep { color: var(--rule); padding: 0 .2rem; }
.empty { color: var(--ink-soft); }
.kicker { font: 600 .9rem/1 var(--sans); color: var(--accent); margin: 1rem 0 .75rem; }
.paper h1, .page-title { font: 600 2.4rem/1.12 var(--serif); margin: 0 0 .75rem; letter-spacing: -.01em; text-wrap: balance; }
.paper .authors { font-size: 1.3rem; }
.get { margin: 1.5rem 0; }
.download { display: inline-block; padding: .6rem 1.1rem; background: var(--accent); color: var(--paper); font: 600 1rem/1.2 var(--sans); text-decoration: none; border-radius: 2px; }
.download:hover { background: var(--accent-hover); color: var(--paper); }
.download small { font-weight: 400; opacity: .85; margin-left: .3rem; }
.paper h2, .about h2 { font: 600 1rem/1.2 var(--sans); margin: 2rem 0 .5rem; }
.abstract p { margin: 0 0 .8rem; }
.cite { margin-top: 2rem; padding: 1rem 1.1rem; background: var(--wash); }
.cite h2 { margin-top: 0; }
.cite p { margin: 0 0 .4rem; font-size: 1.05rem; overflow-wrap: anywhere; }
.cite p:last-child { margin: 0; font: .95rem/1.4 var(--sans); }
.board { list-style: none; padding: 0; margin: 0; }
.board li { padding: .2rem 0; }
.facts { display: grid; grid-template-columns: max-content 1fr; gap: .35rem 1.25rem; margin: 0; font-size: 1rem; }
.facts dt { font-weight: 600; color: var(--ink); }
.facts dd { margin: 0; }
footer { border-top: 1px solid var(--rule); padding: 1.25rem 0 3rem; }
footer p { margin: 0 0 .3rem; }
@media (max-width: 34rem) {
  body { font-size: 1.0625rem; }
  .masthead { padding-top: 1.75rem; }
  .journal { font-size: 1.6rem; }
  .paper h1, .page-title { font-size: 1.9rem; }
}
`
