import { test } from 'node:test'
import assert from 'node:assert/strict'
import * as bib from '../lib/bibtex.js'

const SAMPLE = `
% exported from a reference manager
@string{bsh = "BSH Hausger{\\"a}te GmbH"}
@comment{ this is ignored, even with an @fake{entry} inside }
@Manual{dw450-2026,
  author    = {M{\\"u}ller, J{\\"o}rg and Priya Patel and {Kitchen Appliances Working Group}},
  title     = {Dishwasher {DW-450}: Owner's Manual --- Installation \\& Use},
  organization = bsh,
  year      = 2026,
  month     = mar,
  edition   = "2nd",
  note      = "Revised " # "edition, " # {pages 1--48},
  url       = {https://example.org/manuals/dw450.pdf}
}
`

test('reads a realistic entry: macros, months, concatenation, nesting', () => {
  const { entries, errors } = bib.parseBibtex(SAMPLE)
  assert.deepEqual(errors, [])
  assert.equal(entries.length, 1)
  const e = entries[0]
  assert.equal(e.type, 'manual')
  assert.equal(e.key, 'dw450-2026')
  assert.deepEqual(e.order, ['author', 'title', 'organization', 'year', 'month', 'edition', 'note', 'url'])
  assert.equal(e.fields.year, '2026')
  assert.equal(e.fields.month, 'March')
  assert.equal(e.fields.title, "Dishwasher {DW-450}: Owner's Manual --- Installation \\& Use")
  assert.equal(e.fields.note, 'Revised edition, pages 1--48')
})

test('turns LaTeX into readable text', () => {
  const { entries } = bib.parseBibtex(SAMPLE)
  const s = bib.summarize(entries[0])
  assert.equal(s.title, 'Dishwasher DW-450: Owner’s Manual — Installation & Use'.replace('’', "'"))
  assert.equal(s.publisher, 'BSH Hausgeräte GmbH')
  assert.equal(s.note, 'Revised edition, pages 1–48')
  assert.deepEqual(s.authors, ['Jörg Müller', 'Priya Patel', 'Kitchen Appliances Working Group'])
  assert.equal(bib.latexToUnicode('Fran\\c{c}ois \\v{S}ime\\v{c}ek, {\\aa}ngstr{\\o}m, na\\"{\\i}ve, 50\\% off'), 'François Šimeček, ångstrøm, naïve, 50% off')
  assert.equal(bib.latexToUnicode('\\emph{Very} \\textbf{bold}~text'), 'Very bold text')
})

test('author names in every common form', () => {
  assert.deepEqual(bib.splitAuthors('Knuth, Donald E. and van der Berg, Anna and Smith, Jr., John and others'),
    ['Donald E. Knuth', 'Anna van der Berg', 'John Smith, Jr.', 'et al.'])
  assert.deepEqual(bib.splitAuthors('{Barnes and Noble} and Ada Lovelace'), ['Barnes and Noble', 'Ada Lovelace'])
  assert.deepEqual(bib.splitAuthors(''), [])
})

test('broken input gives a line number, and good entries after it still load', () => {
  const { entries, errors } = bib.parseBibtex('@manual{a,\n  title = {Unclosed\n}\n@manual{b, title = {Fine}}')
  assert.equal(errors.length, 1)
  assert.match(errors[0], /^Line \d+:/)
  assert.deepEqual(entries.map((e) => e.key), ['b'])
  assert.match(bib.parseBibtex('@manual{x, publisher = nosuchmacro}').errors[0], /unknown macro "nosuchmacro"/)
})

test('readSingleEntry: exactly one entry with a usable key', () => {
  assert.equal(bib.readSingleEntry('').entry, null)
  assert.equal(bib.readSingleEntry('').error, null)
  assert.match(bib.readSingleEntry('just some text').error, /No BibTeX entry found/)
  assert.match(bib.readSingleEntry('@misc{a, title={A}} @misc{b, title={B}}').error, /2 entries/)
  assert.match(bib.readSingleEntry('@misc{has space, title={A}}').error, /expected a comma|citation key/)
  assert.match(bib.readSingleEntry('x'.repeat(bib.MAX_BIBTEX + 1)).error, /too long/)
  assert.equal(bib.readSingleEntry(SAMPLE).entry.key, 'dw450-2026')
})

test('formatting round-trips: what we write, we read back identically', () => {
  const e = bib.parseBibtex(SAMPLE).entries[0]
  const text = bib.formatEntry(e)
  assert.match(text, /^@manual\{dw450-2026,\n {2}author {7}= \{M\{\\"u\}ller/)
  const again = bib.parseBibtex(text).entries[0]
  assert.deepEqual(again.fields, e.fields)
  assert.deepEqual(again.order, e.order)
})

test('generated entries for manuals without their own', () => {
  const text = bib.generateEntry({ title: 'Boiler 50% & more', path: '/manuals/boiler.pdf', year: 2025, seq: 7 }, ['Jörg Müller', 'ACME'], '4C1E-A9F2')
  const e = bib.parseBibtex(text).entries[0]
  assert.equal(e.type, 'article')
  assert.equal(e.key, 'muller2025boiler')
  assert.deepEqual(bib.splitAuthors(e.fields.author), ['Jörg Müller', 'ACME'])
  assert.equal(bib.summarize(e).title, 'Boiler 50% & more')
  assert.equal(e.fields.howpublished, 'Journal:4C1E-A9F2/manuals/boiler.pdf')
  assert.match(e.fields.note, /volume 2025, article 7/)
  const anon = bib.parseBibtex(bib.generateEntry({ path: '/manuals/x.pdf', seq: 1 }, [], 'AAAA-BBBB')).entries[0]
  assert.equal(anon.key, 'articlendxpdf')
  assert.equal(anon.fields.author, undefined)
})

test('months are written back as their standard macros', () => {
  const { entry } = bib.readSingleEntry("@misc{k, title = {T}, month = mar, year = 2026}")
  assert.match(bib.formatEntry(entry), /month = mar,/)
  assert.equal(bib.readSingleEntry(bib.formatEntry(entry)).entry.fields.month, 'March')
})

test('citations are rendered from the entry in the shelf style', () => {
  const cite = (text) => bib.citationText(bib.citeEntry(bib.readSingleEntry(text).entry))
  assert.equal(cite('@Manual{dw450, author = {M{\\"u}ller, J{\\"o}rg and Priya Patel and Dana Okafor}, title = "Dishwasher {DW-450}: Owner\'s Manual", organization = {BSH}, edition = {Third}, year = 2026, month = mar, doi = {https://doi.org/10.5555/dw450}}'),
    "Jörg Müller, Priya Patel, and Dana Okafor (2026, March). Dishwasher DW-450: Owner's Manual (Third ed.). BSH. https://doi.org/10.5555/dw450")
  // A corporate author that is also the publisher is named once.
  assert.equal(cite('@manual{x, author = {{Kestrel Home Appliances}}, title = {Furnace filter}, organization = {Kestrel Home Appliances}, year = 2023}'),
    'Kestrel Home Appliances (2023). Furnace filter.')
  assert.equal(cite('@article{a, author = {A. Smith and B. Jones and others}, title = {On hinges}, journal = {Journal of Doors}, volume = 12, number = 3, pages = {45--67}, year = 2020}'),
    'A. Smith, B. Jones, et al. (2020). On hinges. Journal of Doors, 12(3), 45–67.')
  assert.equal(cite('@inproceedings{p, author = {Lee, Ann}, title = {Fast valves}, booktitle = {Proc. Plumbing}, pages = {1-9}, year = 2019, publisher = {ACM}}'),
    'Ann Lee (2019). Fast valves. In Proc. Plumbing (pp. 1–9). ACM.')
  // No author: the title leads. Identifiers keep their hyphens.
  assert.equal(cite('@manual{g, title = {Rear hub service}, note = {Manual Shelf 4698-4399, article 5}, howpublished = {shelf:4698-4399/manuals/bike.pdf}}'),
    'Rear hub service (n.d.). Manual Shelf 4698-4399, article 5. shelf:4698-4399/manuals/bike.pdf')
  assert.equal(cite('@book{e, editor = {Jo Bloggs and Kim Lee}, title = {Why fix it?}, publisher = {Wiley}, year = 2010, url = {\\url{https://example.org/rh}}}'),
    'Jo Bloggs and Kim Lee (Eds.) (2010). Why fix it? Wiley. https://example.org/rh')
  // Titles of standalone works are italic; journals are, article titles aren't.
  const segs = bib.citeEntry(bib.readSingleEntry('@article{a, author={A B}, title={T}, journal={J}, volume=1, year=2000}').entry)
  assert.deepEqual(segs.filter((x) => x.em).map((x) => x.text), ['J', '1'])
})
