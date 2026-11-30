// OpenPGP signature checking for the shelf, built on OpenPGP.js.
//
// Runs in the page (browser and desktop app) and in Node tests. OpenPGP.js is
// passed in rather than imported, so the page can load it from /vendor and the
// tests from node_modules.
//
// Every viewer runs this themselves. The shelf only stores the signature, the
// signer's public key and the fingerprint the owner recorded; nobody has to
// take the owner's word that a signature is good.

export class PgpError extends Error {
  constructor (code, message) { super(message); this.code = code }
}

const enc = new TextEncoder()
const dec = new TextDecoder()

export function toU8 (x) {
  if (x instanceof Uint8Array) return x
  if (x instanceof ArrayBuffer) return new Uint8Array(x)
  if (ArrayBuffer.isView(x)) return new Uint8Array(x.buffer, x.byteOffset, x.byteLength)
  if (typeof x === 'string') return enc.encode(x)
  throw new TypeError('expected bytes or text')
}

export function looksArmored (bytes, label) {
  const head = dec.decode(toU8(bytes).subarray(0, 4096))
  return head.includes(`-----BEGIN ${label}-----`)
}

const hex = (u8) => Array.from(u8, (b) => b.toString(16).padStart(2, '0')).join('').toUpperCase()

/** 'C041 6C1B 111B 0DFC 7A01  9577 9AF5 816A CEF6 715F' (GnuPG style for v4). */
export function formatFingerprint (fpr) {
  const groups = String(fpr || '').toUpperCase().match(/.{1,4}/g) || []
  if (groups.length === 10) return groups.slice(0, 5).join(' ') + '  ' + groups.slice(5).join(' ')
  return groups.join(' ')
}

export async function readSignatureAny (openpgp, bytes) {
  const u8 = toU8(bytes)
  if (looksArmored(u8, 'PGP SIGNATURE')) return openpgp.readSignature({ armoredSignature: dec.decode(u8) })
  if (looksArmored(u8, 'PGP MESSAGE')) throw new PgpError('not-detached', 'That is a signed message, not a detached signature. Ask for a detached signature (.asc or .sig).')
  return openpgp.readSignature({ binarySignature: u8 })
}

export async function readKeyAny (openpgp, bytes) {
  const u8 = toU8(bytes)
  if (looksArmored(u8, 'PGP PRIVATE KEY BLOCK')) throw new PgpError('private-key', 'That is a private key. Only the signer’s public key should be shared, and they should keep this one secret.')
  const key = looksArmored(u8, 'PGP PUBLIC KEY BLOCK')
    ? await openpgp.readKey({ armoredKey: dec.decode(u8) })
    : await openpgp.readKey({ binaryKey: u8 })
  if (key.isPrivate()) throw new PgpError('private-key', 'That is a private key. Only the signer’s public key should be shared, and they should keep this one secret.')
  return key
}

/** Who a signature says made it: issuer fingerprint (preferred) or key ID, and when. */
export function issuerOf (sig) {
  const p = sig.packets && sig.packets[0]
  if (!p) throw new PgpError('empty', 'That signature file is empty.')
  let keyId = null
  try {
    if (p.issuerKeyID && !(p.issuerKeyID.isNull && p.issuerKeyID.isNull())) keyId = p.issuerKeyID.toHex().toUpperCase()
  } catch {}
  if (keyId === '0000000000000000') keyId = null
  return {
    fingerprint: p.issuerFingerprint && p.issuerFingerprint.length ? hex(p.issuerFingerprint) : null,
    keyId,
    created: p.created || null
  }
}

/** Fingerprints of the primary key and every subkey, upper-case. */
export function keyFingerprints (key) {
  return [key.getFingerprint(), ...key.getSubkeys().map((s) => s.getFingerprint())].map((f) => f.toUpperCase())
}

export function keyMatches (key, issuer) {
  if (issuer.fingerprint) return keyFingerprints(key).includes(issuer.fingerprint)
  if (issuer.keyId) return key.getKeyIDs().some((id) => id.toHex().toUpperCase() === issuer.keyId)
  return false
}

const CLAIM_NOTATIONS = new Set(['proof@ariadne.id', 'proof@metacode.biz'])

/** Keyoxide identity claims on a self-signature (unverified; Keyoxide checks them). */
export function claimsOf (selfCertification) {
  const raw = (selfCertification && selfCertification.rawNotations) || []
  return raw.filter((n) => CLAIM_NOTATIONS.has(n.name)).map((n) => dec.decode(toU8(n.value)))
}

const REVOCATION_REASONS = { 0: 'no reason given', 1: 'replaced by a newer key', 2: 'key compromised', 3: 'key no longer used' }

export function revocationOf (key) {
  const r = (key.revocationSignatures || [])[0]
  if (!r) return null
  const flag = r.reasonForRevocationFlag ?? 0
  return { reason: REVOCATION_REASONS[flag] || 'no reason given', compromised: flag === 2, note: r.reasonForRevocationString || '', at: r.created || null }
}

/** Name, email, claims and dates for display, from the key itself. */
export async function describeKey (key) {
  const out = { fingerprint: key.getFingerprint().toUpperCase(), name: '', email: '', userID: '', claims: [], created: null, expires: null }
  let user = null
  let cert = null
  try {
    const primary = await key.getPrimaryUser()
    user = primary.user
    cert = primary.selfCertification
  } catch {
    // Expired or revoked keys have no currently valid primary user; show the
    // first user ID anyway (its signature was valid when the key was).
    user = (key.users || []).find((u) => u.userID) || null
    cert = user && user.selfCertifications && user.selfCertifications[user.selfCertifications.length - 1]
  }
  if (user && user.userID) {
    out.userID = user.userID.userID || ''
    out.name = user.userID.name || ''
    out.email = user.userID.email || ''
  }
  out.claims = claimsOf(cert)
  try { out.created = key.getCreationTime() } catch {}
  try {
    const exp = await key.getExpirationTime()
    out.expires = exp instanceof Date ? exp : null // Infinity = never
  } catch {}
  return out
}

/** Sort OpenPGP.js verification errors into "doesn't match" vs. other problems. */
export function classifyFailure (message) {
  const m = String(message || '')
  if (/revoked/i.test(m)) return 'revoked'
  if (/expired/i.test(m)) return 'expired'
  if (/digest did not match|signature did not verify|verification failed|invalid signature|signed digest/i.test(m)) return 'bad'
  return 'error'
}

/**
 * Check a detached signature over `data` with `key`.
 * @returns {Promise<{ status: 'valid'|'revoked'|'bad'|'wrong-key'|'key-mismatch'|'expired'|'error',
 *   message, signedAt, issuer, signer, revoked, revocation, expiredNow }>}
 *   status 'valid' can still come with expiredNow: true (signed while the key was valid).
 */
export async function verifyDetached (openpgp, { data, signature, key, expectedFingerprint = null, now = new Date() }) {
  const r = { status: 'error', message: '', signedAt: null, issuer: null, signer: null, revoked: false, revocation: null, expiredNow: false }
  let sig, k
  try { sig = await readSignatureAny(openpgp, signature) } catch (err) { return { ...r, message: err.code ? err.message : 'Could not read the signature: ' + err.message } }
  try { k = await readKeyAny(openpgp, key) } catch (err) { return { ...r, message: err.code ? err.message : 'Could not read the public key: ' + err.message } }

  r.issuer = issuerOf(sig)
  r.signedAt = r.issuer.created
  r.signer = await describeKey(k)

  if (expectedFingerprint && r.signer.fingerprint !== String(expectedFingerprint).toUpperCase()) {
    return { ...r, status: 'key-mismatch', message: 'The stored key does not have the fingerprint this signature was recorded with.' }
  }
  if (!keyMatches(k, r.issuer)) {
    return { ...r, status: 'wrong-key', message: 'This signature was made by a different key.' }
  }

  try { r.revoked = await k.isRevoked() } catch {}
  if (r.revoked) r.revocation = revocationOf(k)
  r.expiredNow = !!(r.signer.expires && r.signer.expires.getTime() < now.getTime())

  try {
    const message = await openpgp.createMessage({ binary: toU8(data) })
    // Check as of when it was signed, so a key that expired later still counts.
    const { signatures } = await openpgp.verify({ message, signature: sig, verificationKeys: k, date: r.signedAt || now })
    await signatures[0].verified
    r.status = r.revoked ? 'revoked' : 'valid'
    r.message = r.revoked
      ? `The signature matches, but the key was revoked (${r.revocation ? r.revocation.reason : 'no reason given'}).`
      : r.expiredNow ? 'Signed while the key was valid. The key has expired since.' : 'The signature matches this file.'
  } catch (err) {
    const kind = classifyFailure(err && err.message)
    // Not matching the file is the more basic failure, so it wins over a revocation.
    r.status = kind === 'bad' ? 'bad' : r.revoked ? 'revoked' : kind
    r.message = r.status === 'bad' ? 'The signature does not match this file.' + (r.revoked ? ' The key has also been revoked.' : '')
      : r.status === 'revoked' ? `The key was revoked (${r.revocation ? r.revocation.reason : 'no reason given'}).`
        : r.status === 'expired' ? 'The key had expired when this was signed.'
          : 'Could not check: ' + (err && err.message)
  }
  return r
}

/** Armor a signature or public key so it can be stored as text. */
export async function armorSignature (openpgp, bytes) { return (await readSignatureAny(openpgp, bytes)).armor() }
export async function armorPublicKey (openpgp, bytes) { return (await readKeyAny(openpgp, bytes)).toPublic().armor() }

/** Links for a signer: their Keyoxide profile and where their key is published. */
export function signerLinks ({ fingerprint, email, source }) {
  const fpr = String(fingerprint || '').toUpperCase()
  const links = []
  if (source && source.kind === 'wkd' && email) links.push({ label: 'Keyoxide profile', url: `https://keyoxide.org/wkd/${encodeURIComponent(email)}` })
  else links.push({ label: 'Keyoxide profile', url: `https://keyoxide.org/${fpr}` })
  if (source && source.kind === 'vks') links.push({ label: 'Key on keys.openpgp.org', url: `${source.ref.replace(/\/+$/, '')}/search?q=${fpr}` })
  else if (source && source.kind === 'hkp') links.push({ label: `Key on ${hostOf(source.ref)}`, url: `${source.ref.replace(/\/+$/, '')}/pks/lookup?op=index&search=0x${fpr}` })
  else links.push({ label: 'Key on keys.openpgp.org', url: `https://keys.openpgp.org/search?q=${fpr}` })
  return links
}

function hostOf (u) { try { return new URL(u).host } catch { return 'keyserver' } }

/** Human description of where a stored key came from. */
export function sourceLabel (source) {
  if (!source) return ''
  if (source.kind === 'vks' || source.kind === 'hkp') return `Key from ${hostOf(source.ref)}`
  if (source.kind === 'wkd') return `Key from ${String(source.ref).split('@')[1] || 'the signer’s domain'} (WKD)`
  return 'Key file sent by the signer'
}
