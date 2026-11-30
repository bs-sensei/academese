// Read-side helpers over the Autobase view (a Hyperbee, or anything with the
// same get/createReadStream shape). These never write, so they can run any time.
import { keys, TEMPLATE_FORMATS } from './protocol.js'
import { bibFacts } from './bibtex.js'

async function getVal (view, key) {
  const node = await view.get(key)
  return node ? node.value : null
}

async function scan (view, prefix) {
  const out = []
  // All our key characters are ASCII, so '\xff' (encoded as 0xC3 0xBF) sorts after them.
  for await (const { key, value } of view.createReadStream({ gt: prefix, lt: prefix + '\xff' })) {
    out.push({ key: key.slice(prefix.length), value })
  }
  return out
}

export const getAdmin = (view) => getVal(view, 'meta!admin')
export const getDriveKey = (view) => getVal(view, 'meta!drive')
export const getMember = (view, writerHex) => getVal(view, keys.member(writerHex))

export async function listMembers (view) {
  return (await scan(view, 'member!')).map(({ key, value }) => ({ key, ...value }))
}

// The manual's year and date come from its BibTeX entry. Manuals published
// before BibTeX fall back to the date received, if one was recorded.
function withStats (path, value, stats, signatures = []) {
  const s = stats || {}
  const count = s.count || 0
  const bib = bibFacts(value.bibtex)
  const legacy = value.submittedAt ? Number(value.submittedAt.slice(0, 4)) : null
  const year = bib ? bib.year : legacy
  return {
    path,
    ...value,
    signatures,
    authors: bib ? bib.authors : [],
    publisher: bib ? bib.publisher : '',
    year,
    // Sortable: "2026-03", "2026-00" when only the year is known, "" when undated.
    date: bib ? (bib.year ? `${bib.year}-${String(bib.month).padStart(2, '0')}` : '') : (value.submittedAt || '').slice(0, 7),
    ratings: count,
    average: count ? s.sum / count : null,
    comments: s.comments || 0
  }
}

// One pass over files and one over stats: O(files), independent of how many
// comments exist.
export async function listFiles (view, { includeUnpublished = false } = {}) {
  const stats = new Map((await scan(view, 'stats!')).map((r) => [r.key, r.value]))
  // sig!<path>!<FPR>: the fingerprint is the last 40 or 64 characters.
  const sigs = new Map()
  for (const { key, value } of await scan(view, 'sig!')) {
    const path = key.slice(0, key.length - value.fingerprint.length - 1)
    if (!sigs.has(path)) sigs.set(path, [])
    sigs.get(path).push(value)
  }
  const files = []
  for (const { key: path, value } of await scan(view, 'file!')) {
    if (!value.published && !includeUnpublished) continue
    files.push(withStats(path, value, stats.get(path), sigs.get(path)))
  }
  return files
}

export async function getFile (view, path) {
  const value = await getVal(view, keys.file(path))
  if (!value) return null
  const signatures = (await scan(view, keys.sigPrefix(path))).map((r) => r.value)
  return withStats(path, value, await getVal(view, keys.stats(path)), signatures)
}

export async function listComments (view, path, { includeHidden = false } = {}) {
  const rows = await scan(view, keys.commentPrefix(path))
  return rows.map((r) => r.value).filter((c) => includeHidden || !c.hidden)
}

export async function getRating (view, path, writerHex) {
  return getVal(view, keys.rating(path, writerHex))
}

export async function listRejects (view) {
  return (await scan(view, 'reject!')).map((r) => r.value)
}

// ---- version 2 ----------------------------------------------------------------

export const getDriveOf = (view, writerHex) => getVal(view, keys.drive(writerHex))

/** Every registered drive: [{ writer, drive }], plus the shelf's original drive. */
export async function listDrives (view) {
  const out = (await scan(view, 'driveOwner!')).map(({ key, value }) => ({ writer: value, drive: key }))
  const legacy = await getVal(view, 'meta!drive')
  if (legacy && !out.some((d) => d.drive === legacy)) out.push({ writer: await getVal(view, 'meta!admin'), drive: legacy })
  return out.sort((a, b) => a.drive.localeCompare(b.drive))
}

export const getPending = (view, path) => getVal(view, keys.pending(path))
export async function listPending (view) {
  return (await scan(view, 'pending!')).map(({ key, value }) => ({ path: key, ...value }))
}

export async function getSuccession (view) {
  return (await getVal(view, 'meta!succession')) || { successor: null, deadman: false, days: 60 }
}
export const getHandover = (view) => getVal(view, 'meta!handover')
export async function getDms (view) {
  const d = (await getVal(view, 'meta!dms')) || {}
  return { lastWitness: d.lastWitness || 0, adminSeen: d.adminSeen || 0, adminSinceWitness: d.adminSinceWitness !== false }
}
export const getCheckin = (view) => getVal(view, 'meta!checkin')

export const getProfile = (view, writerHex) => getVal(view, keys.profile(writerHex))
export async function listProfiles (view) {
  return (await scan(view, 'profile!')).map(({ key, value }) => ({ writer: key, ...value }))
}

export async function listRequests (view) {
  return (await scan(view, 'request!')).map(({ value }) => value)
}
export const getDriveOwner = (view, driveHex) => getVal(view, keys.driveOwner(driveHex))

const EMPTY_JOURNAL = { title: '', description: '', publisher: '', issn: '', contact: '', license: '', peerReview: '', ethics: '', zenodoCommunity: '', site: { public: false, url: '' } }
/** The journal's details (title, ISSN, policies, public website...). Never null. */
export async function getJournal (view) {
  const j = await getVal(view, 'meta!journal')
  return j ? { ...EMPTY_JOURNAL, ...j, site: { ...EMPTY_JOURNAL.site, ...(j.site || {}) } } : structuredCloneSafe(EMPTY_JOURNAL)
}
const structuredCloneSafe = (o) => JSON.parse(JSON.stringify(o))

export const getTemplate = (view, id) => getVal(view, keys.template(id))
/** Author templates, in the order of TEMPLATE_FORMATS, then by name. */
export async function listTemplates (view) {
  const order = new Map(TEMPLATE_FORMATS.map((f, i) => [f, i]))
  return (await scan(view, 'template!')).map((r) => r.value)
    .sort((a, b) => (order.get(a.format) ?? 99) - (order.get(b.format) ?? 99) || a.name.localeCompare(b.name))
}
