// Signature checking (ui/pgp.mjs).
//
// The first group needs nothing installed. The second runs OpenPGP.js against
// real keys and signatures made with GnuPG (test/fixtures/pgp), so two
// independent implementations have to agree. It skips until `npm install`.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import * as pgp from '../ui/pgp.mjs'

const FIX = new URL('./fixtures/pgp/', import.meta.url)
const read = (name) => fs.readFileSync(new URL(name, FIX))
const manifest = JSON.parse(read('manifest.json'))

let openpgp = null
try { openpgp = await import('openpgp') } catch {}
const skip = openpgp ? false : 'openpgp not installed (run npm install)'

// ---- no dependencies -----------------------------------------------------------

test('fingerprints format like GnuPG', () => {
  assert.equal(pgp.formatFingerprint('c0416c1b111b0dfc7a0195779af5816acef6715f'), 'C041 6C1B 111B 0DFC 7A01  9577 9AF5 816A CEF6 715F')
  assert.equal(pgp.formatFingerprint('A'.repeat(64)).split(' ').length, 16)
})

test('armor detection', () => {
  assert.equal(pgp.looksArmored(read('priya.dishwasher.asc'), 'PGP SIGNATURE'), true)
  assert.equal(pgp.looksArmored(read('marcus.dishwasher.sig'), 'PGP SIGNATURE'), false)
  assert.equal(pgp.looksArmored(read('priya.pub.asc'), 'PGP PUBLIC KEY BLOCK'), true)
  assert.equal(pgp.looksArmored(read('priya.pub.gpg'), 'PGP PUBLIC KEY BLOCK'), false)
})

test('failure messages are sorted into the right status', () => {
  assert.equal(pgp.classifyFailure('Signed digest did not match'), 'bad')
  assert.equal(pgp.classifyFailure('Error verifying signature: Primary key is revoked'), 'revoked')
  assert.equal(pgp.classifyFailure('Primary key is expired'), 'expired')
  assert.equal(pgp.classifyFailure('Unsupported public key algorithm'), 'error')
})

test('signer links point at Keyoxide and the key source', () => {
  const fpr = 'C0416C1B111B0DFC7A0195779AF5816ACEF6715F'
  assert.deepEqual(pgp.signerLinks({ fingerprint: fpr.toLowerCase(), source: { kind: 'vks', ref: 'https://keys.openpgp.org' } }), [
    { label: 'Keyoxide profile', url: `https://keyoxide.org/${fpr}` },
    { label: 'Key on keys.openpgp.org', url: `https://keys.openpgp.org/search?q=${fpr}` }
  ])
  assert.equal(pgp.signerLinks({ fingerprint: fpr, email: 'm@example.net', source: { kind: 'wkd', ref: 'm@example.net' } })[0].url, 'https://keyoxide.org/wkd/m%40example.net')
  assert.match(pgp.signerLinks({ fingerprint: fpr, source: { kind: 'hkp', ref: 'https://keyserver.ubuntu.com' } })[1].url, /^https:\/\/keyserver\.ubuntu\.com\/pks\/lookup\?op=index&search=0xC041/)
  assert.equal(pgp.sourceLabel({ kind: 'wkd', ref: 'm@example.net' }), 'Key from example.net (WKD)')
  assert.equal(pgp.sourceLabel({ kind: 'file', ref: 'x.asc' }), 'Key file sent by the signer')
})

// ---- with OpenPGP.js, against GnuPG-made fixtures -----------------------------------

for (const s of manifest.signatures) {
  const k = manifest.keys[s.key]
  test(`OpenPGP.js: ${s.file} by ${s.key}'s key over ${s.over} is ${s.expect}`, { skip }, async () => {
    const r = await pgp.verifyDetached(openpgp, {
      data: read(manifest.files[s.over]),
      signature: read(s.file),
      key: read(k.file),
      expectedFingerprint: k.fingerprint
    })
    assert.equal(r.status, s.expect, r.message)
    assert.equal(r.signer.fingerprint, k.fingerprint)
    assert.equal(r.signer.name, k.name)
    assert.equal(r.signer.email, k.email)
    if (s.issuer) assert.equal(r.issuer.fingerprint || r.issuer.keyId, s.issuer.slice(-(r.issuer.fingerprint ? 40 : 16)))
    if (s.expiredNow) assert.equal(r.expiredNow, true)
    if (s.signedAt) assert.equal(r.signedAt.toISOString().slice(0, 19), s.signedAt.slice(0, 19))
    if (k.revoked && s.expect === 'revoked') assert.ok(r.revocation, 'revocation details')
  })
}

test('OpenPGP.js: Keyoxide claims are read from the user ID self-signature', { skip }, async () => {
  const key = await pgp.readKeyAny(openpgp, read('priya.pub.asc'))
  // Notation order on a key carries no meaning (GnuPG stored these reversed), so compare as sets.
  assert.deepEqual([...(await pgp.describeKey(key)).claims].sort(), [...manifest.keys.priya.claims].sort())
})

test('OpenPGP.js: a binary key (as WKD serves it) reads the same as the armored one', { skip }, async () => {
  const a = await pgp.readKeyAny(openpgp, read('priya.pub.asc'))
  const b = await pgp.readKeyAny(openpgp, read('priya.pub.gpg'))
  assert.equal(a.getFingerprint(), b.getFingerprint())
})

test('OpenPGP.js: a stored key with the wrong fingerprint is caught', { skip }, async () => {
  const r = await pgp.verifyDetached(openpgp, {
    data: read('dishwasher-dw450.pdf'), signature: read('priya.dishwasher.asc'), key: read('priya.pub.asc'),
    expectedFingerprint: manifest.keys.marcus.fingerprint
  })
  assert.equal(r.status, 'key-mismatch')
})

test('OpenPGP.js: binary signatures and keys are armored for storage', { skip }, async () => {
  const sig = await pgp.armorSignature(openpgp, read('marcus.dishwasher.sig'))
  assert.match(sig, /^-----BEGIN PGP SIGNATURE-----/)
  const r = await pgp.verifyDetached(openpgp, { data: read('dishwasher-dw450.pdf'), signature: sig, key: read('marcus.pub.asc') })
  assert.equal(r.status, 'valid')
  assert.match(await pgp.armorPublicKey(openpgp, read('priya.pub.gpg')), /^-----BEGIN PGP PUBLIC KEY BLOCK-----/)
})

test('OpenPGP.js: private keys are refused, armored or binary', { skip }, async () => {
  const { privateKey } = await openpgp.generateKey({ userIDs: [{ name: 'Test', email: 't@example.org' }], format: 'object' })
  await assert.rejects(pgp.readKeyAny(openpgp, privateKey.armor()), (e) => e.code === 'private-key')
  await assert.rejects(pgp.readKeyAny(openpgp, privateKey.write()), (e) => e.code === 'private-key')
})

test('OpenPGP.js: a signed message (not detached) gets a clear error', { skip }, async () => {
  const { privateKey } = await openpgp.generateKey({ userIDs: [{ name: 'Test' }], format: 'object' })
  const signed = await openpgp.sign({ message: await openpgp.createMessage({ text: 'hi' }), signingKeys: privateKey })
  await assert.rejects(pgp.readSignatureAny(openpgp, signed), (e) => e.code === 'not-detached')
})
