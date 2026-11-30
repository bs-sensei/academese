// Operations shared by ReviewApp (the real thing) and DemoApp (the stand-in).
// Each class supplies `view`, `writerKey` and `append(op)`; these methods only
// build operations for the gate and read the view, so both behave the same.
// Bare-safe: no runtime built-ins.
import * as q from './queries.js'

export const sharedMethods = {
  // ---- who am I --------------------------------------------------------------
  async isAdmin () { return (await q.getAdmin(this.view)) === this.writerKey },
  async isEditor () {
    const m = await q.getMember(this.view, this.writerKey)
    return !!(m && m.active && (m.role === 'admin' || m.role === 'editor'))
  },
  myDrive () { return q.getDriveOf(this.view, this.writerKey) },

  // ---- people ------------------------------------------------------------------
  addMember (key, name) { return this.append({ type: 'add-writer', key, name }) },
  removeMember (key) { return this.append({ type: 'remove-writer', key }) },
  addEditor (key, name) { return this.append({ type: 'add-editor', key, ...(name ? { name } : {}) }) },
  removeEditor (key) { return this.append({ type: 'remove-editor', key }) },
  addSeeder (key, name) { return this.append({ type: 'add-seeder', key, name }) },
  setIndexer (key, on) { return this.append({ type: 'set-indexer', key, on: !!on }) },
  setProfile ({ key, fingerprint, name, email }) {
    return this.append(key ? { type: 'set-profile', key, fingerprint, name, email: email || null } : { type: 'set-profile', key: '' })
  },
  requestReview (reviewer, title) { return this.append({ type: 'review-request', reviewer, title, ts: Date.now() }) },
  closeRequest (id, outcome) { return this.append({ type: 'review-request-close', id, outcome }) },

  // ---- the administrator's role ----------------------------------------------
  setSuccession ({ successor = null, deadman = false, days = 60 }) {
    return this.append({ type: 'set-succession', successor, deadman: !!deadman, days })
  },
  transferAdmin (to) { return this.append({ type: 'transfer-admin', to }) },
  checkin () { return this.append({ type: 'checkin', ts: Date.now() }) },
  /** The journal's public details; fields left out keep their value. */
  setJournal (fields) { return this.append({ type: 'set-journal', ...fields }) },

  // ---- sign-off and takedowns ---------------------------------------------------
  approve (path, hash) { return this.append({ type: 'approve', path, hash }) },
  withdraw (path) { return this.append({ type: 'withdraw', path }) },
  suspend (path) { return this.append({ type: 'suspend', path }) },
  revoke (path) { return this.append({ type: 'revoke', path }) },
  unpublish (path) { return this.append({ type: 'revoke', path }) },
  restore (path) { return this.append({ type: 'restore', path }) },
  updateFile (path, { title, bibtex }) { return this.append({ type: 'update-file', path, title, bibtex }) },
  rate (path, stars) { return this.append({ type: 'rate', path, stars }) },
  hideComment (author, id) { return this.append({ type: 'hide-comment', author, id }) },

  // ---- reads -------------------------------------------------------------------
  files (opts) { return q.listFiles(this.view, opts) },
  file (path) { return q.getFile(this.view, path) },
  comments (path, opts) { return q.listComments(this.view, path, opts) },
  members () { return q.listMembers(this.view) },
  rejects () { return q.listRejects(this.view) },
  myRating (path) { return q.getRating(this.view, path, this.writerKey) },
  pending () { return q.listPending(this.view) },
  pendingFile (path) { return q.getPending(this.view, path) },
  profiles () { return q.listProfiles(this.view) },
  requests () { return q.listRequests(this.view) },
  drives () { return q.listDrives(this.view) },
  journal () { return q.getJournal(this.view) },
  templates () { return q.listTemplates(this.view) },
  template (id) { return q.getTemplate(this.view, id) },
  removeTemplate (id) { return this.append({ type: 'remove-template', id }) },
  async governance () {
    const [admin, succession, dms, checkin, handover] = await Promise.all([
      q.getAdmin(this.view), q.getSuccession(this.view), q.getDms(this.view), q.getCheckin(this.view), q.getHandover(this.view)
    ])
    return { admin, succession, dms, checkin, handover }
  },

  /** A free path for a new article, so a new file never replaces another one by accident. */
  async freePath (filename) {
    const safe = String(filename || 'article').replace(/[^A-Za-z0-9._-]/g, '-').replace(/^-+/, '') || 'article'
    const dot = safe.lastIndexOf('.')
    const [stem, ext] = dot > 0 ? [safe.slice(0, dot), safe.slice(dot)] : [safe, '']
    for (let n = 1; ; n++) {
      const path = '/manuals/' + stem + (n === 1 ? '' : '-' + n) + ext
      if (!(await q.getFile(this.view, path)) && !(await q.getPending(this.view, path))) return path
    }
  }
}
