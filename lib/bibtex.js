// A small BibTeX reader and writer for manual citations.
//
// No dependencies and no runtime built-ins: it runs in the page, in the web
// server and in the desktop app's Bare worker.
//
// It handles what real .bib files contain: @string macros, month names,
// "#" concatenation, values in {braces} (nested) or "quotes", bare numbers,
// @comment/@preamble blocks, and LaTeX accents ({\"o}, \'e, \c{c}, ...),
// which it turns into Unicode for display. Field values are kept as written
// (with their LaTeX) for copying back out.

export const MAX_BIBTEX = 16 * 1024

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December']
const MONTH_MACROS = Object.fromEntries(['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].map((m, i) => [m, MONTHS[i]]))

export class BibtexError extends Error {
  constructor (message, line) { super(line ? `Line ${line}: ${message}` : message); this.line = line }
}

/**
 * @returns {{ entries: Array<{ type, key, fields: Object<string,string>, order: string[] }>, errors: string[] }}
 *   Field names are lower-case; values are the raw text inside the delimiters.
 */
export function parseBibtex (input) {
  const text = String(input || '')
  const entries = []
  const errors = []
  const macros = { ...MONTH_MACROS }
  let i = 0

  const lineAt = (pos) => text.slice(0, pos).split('\n').length
  const ws = () => { while (i < text.length && /\s/.test(text[i])) i++ }
  const ident = () => {
    const m = /^[^\s"#%'(),={}]+/.exec(text.slice(i))
    if (!m) return ''
    i += m[0].length
    return m[0]
  }

  // {...} with nesting; returns the inside.
  function braced () {
    const start = i
    let depth = 0
    for (; i < text.length; i++) {
      if (text[i] === '\\') { i++; continue }
      if (text[i] === '{') depth++
      else if (text[i] === '}') {
        depth--
        if (depth === 0) { i++; return text.slice(start + 1, i - 1) }
      }
    }
    throw new BibtexError('a { is never closed', lineAt(start))
  }

  // "..." where quotes inside braces don't end it.
  function quoted () {
    const start = i
    let depth = 0
    for (i++; i < text.length; i++) {
      const c = text[i]
      if (c === '\\') { i++; continue }
      if (c === '{') depth++
      else if (c === '}') depth--
      else if (c === '"' && depth === 0) { i++; return text.slice(start + 1, i - 1) }
    }
    throw new BibtexError('a " is never closed', lineAt(start))
  }

  // value ( # value )*
  function value () {
    const parts = []
    while (true) {
      ws()
      const c = text[i]
      if (c === '{') parts.push(braced())
      else if (c === '"') parts.push(quoted())
      else if (/[0-9]/.test(c)) parts.push(ident())
      else {
        const name = ident()
        if (!name) throw new BibtexError('expected a value', lineAt(i))
        const key = name.toLowerCase()
        if (!(key in macros)) throw new BibtexError(`unknown macro "${name}"`, lineAt(i))
        parts.push(macros[key])
      }
      ws()
      if (text[i] === '#') { i++; continue }
      return parts.join('')
    }
  }

  while (i < text.length) {
    const at = text.indexOf('@', i)
    if (at === -1) break
    i = at + 1
    const startLine = lineAt(at)
    try {
      ws()
      const type = ident().toLowerCase()
      if (!type) throw new BibtexError('expected an entry type after @', startLine)
      ws()
      const open = text[i]
      if (open !== '{' && open !== '(') throw new BibtexError(`expected { after @${type}`, startLine)
      const close = open === '{' ? '}' : ')'

      if (type === 'comment' || type === 'preamble') {
        if (open === '{') braced()
        else { const end = text.indexOf(')', i); i = end === -1 ? text.length : end + 1 }
        continue
      }
      i++

      if (type === 'string') {
        ws()
        const name = ident().toLowerCase()
        ws()
        if (text[i] !== '=') throw new BibtexError('expected = in @string', lineAt(i))
        i++
        macros[name] = value()
        ws()
        if (text[i] === close) i++
        continue
      }

      ws()
      const key = ident()
      ws()
      if (text[i] !== ',') {
        if (text[i] === close) { i++; entries.push({ type, key, fields: {}, order: [] }); continue }
        throw new BibtexError(`expected a comma after the citation key "${key}"`, lineAt(i))
      }
      i++
      const fields = {}
      const order = []
      while (true) {
        ws()
        if (text[i] === close) { i++; break }
        if (i >= text.length) throw new BibtexError(`@${type}{${key}, ...} is never closed`, startLine)
        const name = ident().toLowerCase()
        if (!name) throw new BibtexError('expected a field name', lineAt(i))
        ws()
        if (text[i] !== '=') throw new BibtexError(`expected = after "${name}"`, lineAt(i))
        i++
        const v = value()
        if (!(name in fields)) order.push(name)
        fields[name] = v
        ws()
        if (text[i] === ',') { i++; continue }
        if (text[i] === close) { i++; break }
        throw new BibtexError(`expected , or ${close} after the "${name}" field`, lineAt(i))
      }
      entries.push({ type, key, fields, order })
    } catch (err) {
      errors.push(err.message)
      // Resume at the next line that starts with @ after this entry began. (Not
      // after the error position: by then we may have read into the next entry.)
      const re = /\n[ \t]*@/g
      re.lastIndex = at + 1
      const next = re.exec(text)
      i = next ? next.index + 1 : text.length
    }
  }
  return { entries, errors }
}

// ---- LaTeX to Unicode (display only) ---------------------------------------------

const ACCENTS = { '"': '̈', "'": '́', '`': '̀', '^': '̂', '~': '̃', '=': '̄', '.': '̇', u: '̆', v: '̌', H: '̋', c: '̧', k: '̨', r: '̊', d: '̣', b: '̱' }
const SYMBOLS = { ss: 'ß', ae: 'æ', AE: 'Æ', oe: 'œ', OE: 'Œ', aa: 'å', AA: 'Å', o: 'ø', O: 'Ø', l: 'ł', L: 'Ł', i: 'ı', j: 'ȷ', textendash: '–', textemdash: '—', textquoteleft: '‘', textquoteright: '’', textquotedblleft: '“', textquotedblright: '”', ldots: '…', dots: '…', textregistered: '®', texttrademark: '™', copyright: '©', textdegree: '°', S: '§', P: '¶' }
const STYLE_COMMANDS = /\\(?:emph|textit|textbf|textsc|textrm|textsf|texttt|mbox|url|href\{[^{}]*\}|textup|textsl|uppercase|lowercase)\s*\{/g
const nfc = (s) => { try { return s.normalize('NFC') } catch { return s } }

export function latexToUnicode (raw) {
  let s = String(raw || '')
  s = s.replace(/\\([&%$#_{}])/g, (m, c) => `\u0000${c.charCodeAt(0)}\u0000`) // protect escaped specials
  s = s.replace(/\\(["'`^~=.])\s*(?:\{\s*(\\?[A-Za-z])\s*\}|(\\?[A-Za-z]))/g, (m, acc, a, b) => base(a || b) + ACCENTS[acc])
  s = s.replace(/\\([uvHckrdb])\s*(?:\{\s*(\\?[A-Za-z])\s*\}|\s+([A-Za-z]))/g, (m, acc, a, b) => base(a || b) + ACCENTS[acc])
  s = s.replace(/\\([A-Za-z]+)\b\s*(\{\})?/g, (m, cmd) => cmd in SYMBOLS ? SYMBOLS[cmd] : m)
  s = s.replace(STYLE_COMMANDS, '{')
  s = s.replace(/---/g, '—').replace(/--/g, '–').replace(/``/g, '“').replace(/''/g, '”')
  s = s.replace(/(?<!\\)~/g, ' ')
  s = s.replace(/[{}]/g, '')
  s = s.replace(/\u0000(\d+)\u0000/g, (m, code) => String.fromCharCode(Number(code)))
  s = s.replace(/\s+/g, ' ').trim()
  return nfc(s)
}

function base (ch) {
  if (ch === '\\i') return 'i'
  if (ch === '\\j') return 'j'
  return ch
}

// ---- names ------------------------------------------------------------------------

// Split on " and " outside braces.
function splitTop (s, re) {
  const out = []
  let depth = 0
  let start = 0
  for (let i = 0; i < s.length; i++) {
    if (s[i] === '{') depth++
    else if (s[i] === '}') depth--
    else if (depth === 0) {
      re.lastIndex = i
      const m = re.exec(s)
      if (m && m.index === i) { out.push(s.slice(start, i)); start = i + m[0].length; i = start - 1 }
    }
  }
  out.push(s.slice(start))
  return out.map((x) => x.trim()).filter(Boolean)
}

/** Authors as display names: "Last, First" and "First Last" both become "First Last". */
export function splitAuthors (raw) {
  if (!raw) return []
  return splitTop(raw, /\s+and\s+/iy).map((name) => {
    if (/^others$/i.test(name)) return 'et al.'
    if (/^\{.*\}$/.test(name)) return latexToUnicode(name) // {Corporate Author, Inc.}
    const parts = splitTop(name, /\s*,\s*/y)
    if (parts.length >= 2) {
      // "von Last, First" or "von Last, Jr, First"
      const last = parts[0]
      const first = parts[parts.length - 1]
      const jr = parts.length === 3 ? parts[1] : ''
      return latexToUnicode([first, last, jr && ', ' + jr].join(' ').replace(' , ', ', '))
    }
    return latexToUnicode(name)
  })
}

/**
 * Authors split into parts, for services that want them separately (Zenodo,
 * Google Scholar): [{ given, family }] or [{ name }] for a corporate author.
 */
export function authorParts (raw) {
  if (!raw) return []
  return splitTop(raw, /\s+and\s+/iy).filter((n) => !/^others$/i.test(n)).map((name) => {
    if (/^\{.*\}$/.test(name)) return { name: latexToUnicode(name) }
    const parts = splitTop(name, /\s*,\s*/y)
    if (parts.length >= 2) {
      const family = latexToUnicode(parts[0] + (parts.length === 3 ? ', ' + parts[1] : ''))
      return { given: latexToUnicode(parts[parts.length - 1]), family }
    }
    const words = latexToUnicode(name).split(/\s+/)
    if (words.length === 1) return { name: words[0] }
    // "Ludwig van Beethoven": the family name starts at the first lower-case particle.
    let i = words.length - 1
    while (i > 1 && /^[a-z]/.test(words[i - 1])) i--
    return { given: words.slice(0, i).join(' '), family: words.slice(i).join(' ') }
  })
}

/**
 * The same entry with one field set (or removed, for an empty value), tidily
 * formatted. Returns null if the text isn't one readable entry.
 */
export function withField (text, name, value) {
  const { entry } = readSingleEntry(text)
  if (!entry) return null
  const fields = { ...entry.fields }
  const order = (entry.order && entry.order.length ? entry.order : Object.keys(fields)).filter((n) => n !== name)
  if (value) {
    fields[name] = String(value)
    // Before the long fields (abstract, keywords) that reference managers put last.
    const before = order.findIndex((n) => n === 'abstract' || n === 'keywords')
    order.splice(before === -1 ? order.length : before, 0, name)
  } else {
    delete fields[name]
  }
  return formatEntry({ ...entry, fields, order })
}

/** A field as plain display text. */
export function fieldText (entry, name) {
  const v = entry && entry.fields[name]
  return v === undefined ? '' : latexToUnicode(v)
}

// ---- writing ------------------------------------------------------------------------

/** One entry, tidily formatted, values in braces exactly as stored. */
export function formatEntry (entry) {
  const names = entry.order && entry.order.length ? entry.order : Object.keys(entry.fields)
  const width = Math.max(0, ...names.map((n) => n.length))
  // A month spelled out goes back to its standard macro (mar), so styles can abbreviate it.
  const value = (n) => {
    const v = entry.fields[n]
    const i = n === 'month' ? MONTHS.indexOf(v) : -1
    return i >= 0 ? Object.keys(MONTH_MACROS)[i] : `{${v}}`
  }
  const lines = names.map((n) => `  ${n.padEnd(width)} = ${value(n)}`)
  return `@${entry.type}{${entry.key},\n${lines.join(',\n')}\n}\n`
}

/** Read exactly one entry from text the editor supplied, or explain why not. */
export function readSingleEntry (text) {
  const t = String(text || '').trim()
  if (!t) return { entry: null, error: null }
  if (t.length > MAX_BIBTEX) return { entry: null, error: 'That BibTeX is too long (16 KB at most).' }
  const { entries, errors } = parseBibtex(t)
  if (!entries.length) return { entry: null, error: errors[0] ? `That BibTeX could not be read. ${errors[0]}` : 'No BibTeX entry found. Entries start with @, for example @article{...}.' }
  if (entries.length > 1) return { entry: null, error: `That text has ${entries.length} entries. Paste only the one for this manual.` }
  const entry = entries[0]
  if (!entry.key) return { entry: null, error: 'The entry needs a citation key, as in @article{author2026, ...}.' }
  if (!/^[A-Za-z0-9_:./+-]+$/.test(entry.key)) return { entry: null, error: `The citation key "${entry.key}" may only use letters, digits and _ : . / + -` }
  return { entry, error: errors[0] || null }
}

/** What the page shows: authors, title, year and so on, as plain text. */
export function summarize (entry) {
  if (!entry) return null
  const month = fieldText(entry, 'month')
  return {
    type: entry.type,
    key: entry.key,
    title: fieldText(entry, 'title'),
    authors: splitAuthors(entry.fields.author || entry.fields.editor || ''),
    year: fieldText(entry, 'year'),
    month,
    publisher: fieldText(entry, 'publisher') || fieldText(entry, 'organization') || fieldText(entry, 'institution'),
    edition: fieldText(entry, 'edition'),
    note: fieldText(entry, 'note'),
    url: fieldText(entry, 'url'),
    doi: fieldText(entry, 'doi')
  }
}

const asciiFold = (s) => {
  let t = String(s || '')
  try { t = t.normalize('NFKD') } catch {}
  return t.replace(/[̀-ͯ]/g, '').replace(/[^A-Za-z0-9]+/g, '')
}
// Braces protect capitals and special characters in titles.
const protect = (s) => String(s || '').replace(/([\\{}&%$#_])/g, (m) => (m === '{' || m === '}' ? '' : '\\' + m))

/**
 * A @manual entry built from a manual's details, for manuals without their own.
 * @param {object} f  { title, path, year, submittedAt, seq }
 * @param {string[]} authors  display names
 * @param {string} shelfId  e.g. "4C1E-A9F2"
 */
export function generateEntry (f, authors, shelfId, journalTitle = '') {
  const title = f.title || String(f.path).split('/').pop()
  const year = f.year ? String(f.year) : ''
  const lastOf = (name) => name.trim().split(/\s+/).pop()
  const key = (asciiFold(authors[0] ? lastOf(authors[0]) : 'article').toLowerCase() || 'article') + (year || 'nd') + (asciiFold(title.split(/\s+/)[0]).toLowerCase() || '')
  const fields = {}
  const order = []
  const put = (k, v) => { if (v) { fields[k] = v; order.push(k) } }
  put('author', authors.map((a) => /\s/.test(a) ? protect(a) : `{${protect(a)}}`).join(' and '))
  put('title', `{${protect(title)}}`)
  if (journalTitle) put('journal', `{${protect(journalTitle)}}`)
  put('year', year)
  put('note', `Academese ${shelfId}, ${f.year ? `volume ${f.year}, ` : ''}article ${f.seq}`)
  put('howpublished', `Journal:${shelfId}${f.path}`)
  return formatEntry({ type: 'article', key, fields, order })
}

// ---- citations ------------------------------------------------------------------------

/** "A", "A and B", "A, B, and C"; a trailing "et al." stays as is. */
export function joinNames (names) {
  const list = names.filter(Boolean)
  if (list[list.length - 1] === 'et al.' && list.length > 1) return list.slice(0, -1).join(', ') + ', et al.'
  if (list.length <= 1) return list.join('')
  if (list.length === 2) return list.join(' and ')
  return list.slice(0, -1).join(', ') + ', and ' + list[list.length - 1]
}

/** The four-digit year of an entry, or null. */
export function entryYear (entry) {
  const m = /\b(1[5-9]\d\d|2[01]\d\d)\b/.exec(fieldText(entry, 'year'))
  return m ? Number(m[1]) : null
}

/** 1-12 for the entry's month, or 0. */
export function entryMonth (entry) {
  const m = fieldText(entry, 'month').trim().toLowerCase()
  if (!m) return 0
  const n = Number(m)
  if (Number.isInteger(n) && n >= 1 && n <= 12) return n
  const i = MONTHS.findIndex((x) => x.toLowerCase().startsWith(m.slice(0, 3)))
  return i + 1
}

const CONTAINED = new Set(['article', 'inproceedings', 'conference', 'incollection', 'inbook'])
const end = (t) => /[.!?]["”’)]?$/.test(t) ? t : t + '.'
const tidy = (t) => t.replace(/\s+/g, ' ').trim()
// Page ranges take an en dash: 45-67 and 45--67 both read 45–67.
const range = (t) => t.replace(/(\w)\s*(?:-{1,2}|–)\s*(\w)/g, '$1–$2')
const unurl = (t) => t.replace(/^\\url\{(.*)\}$/, '$1').replace(/^url\{(.*)\}$/, '$1').trim()

/**
 * A readable citation for one entry, in the shelf's author-date style:
 *   Authors (Year, Month). Title (Edition ed.). Publisher. Note. https://doi.org/…
 * Articles and chapters name their journal or book in italics instead.
 * Returns segments, { text, em?, code? }, so a page can style them and
 * plain text is just their concatenation.
 */
export function citeEntry (entry) {
  if (!entry) return []
  const f = (n) => tidy(fieldText(entry, n))
  const out = []
  const put = (text, style = {}) => { if (text) out.push({ text, ...style }) }

  const byEditors = !entry.fields.author && !!entry.fields.editor
  const names = splitAuthors(entry.fields.author || entry.fields.editor || '')
  const who = names.length ? joinNames(names) + (byEditors ? (names.length > 1 ? ' (Eds.)' : ' (Ed.)') : '') : ''
  const year = entryYear(entry)
  const month = entryMonth(entry)
  const date = year ? (month ? `${year}, ${MONTHS[month - 1]}` : String(year)) : (f('year') || 'n.d.')

  const title = f('title') || f('booktitle') || 'Untitled'
  const contained = CONTAINED.has(entry.type) && (f('journal') || f('booktitle'))
  const extras = []
  if (!contained && f('edition')) extras.push(/\bed(ition|\.)?$/i.test(f('edition')) ? f('edition') : `${f('edition')} ed.`)
  if (!contained && f('volume')) extras.push(`Vol. ${f('volume')}`)
  if (['techreport', 'report'].includes(entry.type) && f('number')) extras.push(`Report No. ${f('number')}`)
  const titleTail = extras.length ? ` (${extras.join(', ')})` : ''

  const writeTitle = () => {
    if (contained) put(end(title) + ' ')
    else { put(title, { em: true }); put(titleTail + (titleTail || !/[.!?]$/.test(title) ? '. ' : ' ')) }
  }
  if (who) {
    put(`${who} (${date}). `)
    writeTitle()
  } else {
    // No author: the title leads, then the date (APA's rule).
    writeTitle()
    const last = out[out.length - 1]
    last.text = last.text.trimEnd().replace(/\.$/, '') + ` (${date}). `
  }

  if (contained && entry.type === 'article') {
    put(f('journal'), { em: true })
    if (f('volume')) { put(', '); put(f('volume'), { em: true }) }
    if (f('number')) put(`(${f('number')})`)
    put((f('pages') ? `, ${range(f('pages'))}` : '') + '. ')
  } else if (contained) {
    put('In ')
    put(f('booktitle'), { em: true })
    put((f('pages') ? ` (pp. ${range(f('pages'))})` : '') + '. ')
  }

  // The publisher, unless it is also the (corporate) author.
  const publisher = f('publisher') || f('organization') || f('institution') || f('school')
  if (publisher && publisher !== who) put(end(publisher) + ' ')
  if (f('note')) put(end(f('note')) + ' ')
  // howpublished: words read as a sentence; an identifier (shelf:…) is set like a link.
  const how = f('howpublished')
  const howIsLink = /^(https?:|\\url)/.test(how)
  if (how && !howIsLink && /\s/.test(how)) put(end(how) + ' ')
  if (how && !howIsLink && !/\s/.test(how)) { put(how, { code: true }); put(' ') }
  const doi = f('doi').replace(/^https?:\/\/(dx\.)?doi\.org\//i, '')
  const link = doi ? `https://doi.org/${doi}` : unurl(f('url') || (/^(https?:|\\url)/.test(how) ? how : ''))
  if (link) put(link, { code: true })

  if (out.length) out[out.length - 1].text = out[out.length - 1].text.trimEnd()
  return out
}

/** Plain text of a citation from citeEntry. */
export const citationText = (segments) => segments.map((s) => s.text).join('')

// Parsed facts per stored entry, cached by text: listing thousands of manuals
// shouldn't re-parse unchanged entries on every change.
const factsCache = new Map()
/** { title, authors, year, month, publisher, key } for stored BibTeX text, or null. */
export function bibFacts (text) {
  if (!text) return null
  if (factsCache.has(text)) return factsCache.get(text)
  const entry = parseBibtex(text).entries[0]
  const s = entry ? summarize(entry) : null
  const facts = s ? { title: s.title, authors: s.authors, year: entryYear(entry), month: entryMonth(entry), publisher: s.publisher, key: s.key } : null
  if (factsCache.size > 20000) factsCache.clear()
  factsCache.set(text, facts)
  return facts
}
