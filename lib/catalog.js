// In-memory search index over the published files.
//
// Rebuilt lazily after the view changes. One rebuild is a single pass over
// file! and stats! entries, so hundreds to tens of thousands of manuals stay
// fast; queries then run against plain arrays. (Past that, you'd maintain
// sorted secondary keys in the view itself, e.g. byyear!<year>!<path>.)

const norm = (s) => String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' })

export const SORTS = ['newest', 'oldest', 'title', 'rating', 'discussed', 'added']

export class Catalog {
  constructor (load) {
    this.load = load // async () => files[] (queries.listFiles shape)
    this.items = []
    this.dirty = true
    this._p = null
  }

  invalidate () { this.dirty = true }

  ensure () {
    if (!this._p) this._p = this._run().finally(() => { this._p = null })
    return this._p
  }

  async _run () {
    while (this.dirty) {
      this.dirty = false
      const files = await this.load()
      this.items = files.map((f) => {
        const name = f.path.split('/').pop()
        const display = f.title || name
        // BibTeX authors and publisher, and signers: search finds manuals by any of them.
        const signers = (f.signatures || []).map((s) => `${s.signer} ${s.email || ''}`).join(' ')
        // Keep list results light; the manual page has the full entry. The
        // legacy submission fields aren't authorship, so they aren't searched.
        const { bibtex, submittedBy, submittedAt, ...rest } = f
        return { ...rest, hasBibtex: !!bibtex, name, _hay: norm(`${display} ${(f.authors || []).join(' ')} ${f.publisher || ''} ${signers} ${name}`), _title: display }
      })
    }
  }

  get total () { return this.items.length }

  query ({ q = '', year = '', sort = 'newest', offset = 0, limit = 60 } = {}) {
    const tokens = norm(q).split(/\s+/).filter(Boolean)
    const matched = tokens.length ? this.items.filter((it) => tokens.every((t) => it._hay.includes(t))) : this.items

    // Year counts reflect the search, so the dropdown never offers empty years.
    const counts = new Map()
    for (const it of matched) counts.set(it.year, (counts.get(it.year) || 0) + 1)
    const years = [...counts.entries()]
      .map(([y, count]) => ({ year: y === null ? 'unknown' : y, count }))
      .sort((a, b) => (a.year === 'unknown') - (b.year === 'unknown') || b.year - a.year)

    let rows = matched
    if (year === 'unknown') rows = rows.filter((it) => it.year === null)
    else if (year) rows = rows.filter((it) => it.year === Number(year))

    rows = [...rows].sort(comparator(SORTS.includes(sort) ? sort : 'newest'))
    const start = Math.max(0, Number(offset) || 0)
    const size = Math.min(200, Math.max(1, Number(limit) || 60))
    return {
      total: rows.length,
      offset: start,
      items: rows.slice(start, start + size).map(strip),
      years,
      all: this.items.length
    }
  }
}

function strip ({ _hay, _title, ...rest }) { return rest }

function byTitle (a, b) { return collator.compare(a._title, b._title) }

function comparator (sort) {
  switch (sort) {
    case 'oldest':
      return (a, b) => (!a.date) - (!b.date) || (a.date < b.date ? -1 : a.date > b.date ? 1 : 0) || a.seq - b.seq
    case 'title':
      return byTitle
    case 'rating':
      return (a, b) => (b.average ?? -1) - (a.average ?? -1) || b.ratings - a.ratings || byTitle(a, b)
    case 'discussed':
      return (a, b) => b.comments - a.comments || byTitle(a, b)
    case 'added':
      return (a, b) => b.seq - a.seq
    default: // newest (by the BibTeX date) first; undated last, newest-published first among them
      return (a, b) => (!a.date) - (!b.date) || (a.date > b.date ? -1 : a.date < b.date ? 1 : 0) || b.seq - a.seq
  }
}
