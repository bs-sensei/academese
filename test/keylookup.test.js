// Key lookup (VKS, HKP, WKD) with the network mocked out.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import fs from 'node:fs'
const require = createRequire(import.meta.url)
const { lookupKey, wkdUrls, zbase32, parseServers, normalizeQuery } = require('../lib/keylookup.cjs')

const FIX = new URL('./fixtures/pgp/', import.meta.url)
const ARMORED = fs.readFileSync(new URL('priya.pub.asc', FIX), 'utf8')
const BINARY = fs.readFileSync(new URL('priya.pub.gpg', FIX))
const FPR = 'C0416C1B111B0DFC7A0195779AF5816ACEF6715F'

// A fake fetch: a table of URL -> response, recording what was asked for.
function fakeFetch (routes) {
  const calls = []
  const fn = async (url, init) => {
    calls.push(url)
    const r = routes[url]
    if (r instanceof Error) throw r
    if (!r) return new Response('not found', { status: 404 })
    return new Response(r.body, { status: r.status || 200, headers: r.headers || {} })
  }
  fn.calls = calls
  return fn
}

test('WKD: the spec example hashes and builds both URLs', () => {
  // draft-koch-openpgp-webkey-service: Joe.Doe@Example.ORG
  const w = wkdUrls('Joe.Doe@Example.ORG')
  assert.equal(w.hash, 'iy9q119eutrkn8s1mk4r39qejnbu3n5q')
  assert.equal(w.direct, 'https://example.org/.well-known/openpgpkey/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe')
  assert.equal(w.advanced, 'https://openpgpkey.example.org/.well-known/openpgpkey/example.org/hu/iy9q119eutrkn8s1mk4r39qejnbu3n5q?l=Joe.Doe')
  assert.equal(zbase32(Buffer.alloc(0)), '')
})

test('WKD refuses private and non-domain targets', () => {
  for (const bad of ['a@localhost', 'a@192.168.1.10', 'a@printer.local', 'a@nas.lan', 'a@[::1]', 'nope']) {
    assert.throws(() => wkdUrls(bad), /public domains|not an email/, bad)
  }
})

test('queries are normalized and validated', () => {
  assert.deepEqual(normalizeQuery({ fingerprint: '0xc041 6c1b 111b 0dfc 7a01  9577 9af5 816a cef6 715f' }), { fingerprint: FPR })
  assert.deepEqual(normalizeQuery({ keyId: '9af5816acef6715f' }), { keyId: '9AF5816ACEF6715F' })
  assert.throws(() => normalizeQuery({ fingerprint: 'abc' }), /fingerprint/)
  assert.throws(() => normalizeQuery({}), /Give a fingerprint/)
  assert.deepEqual(parseServers('vks:https://k.example,hkp:https://h.example/'), [{ kind: 'vks', base: 'https://k.example' }, { kind: 'hkp', base: 'https://h.example' }])
  assert.throws(() => parseServers('hkp:http://insecure.example'), /bad keyserver/)
})

test('fingerprint lookup: keys.openpgp.org first', async () => {
  const f = fakeFetch({ [`https://keys.openpgp.org/vks/v1/by-fingerprint/${FPR}`]: { body: ARMORED } })
  const r = await lookupKey({ fingerprint: FPR.toLowerCase() }, { fetch: f })
  assert.equal(r.format, 'armored')
  assert.deepEqual(r.source, { kind: 'vks', ref: 'https://keys.openpgp.org' })
  assert.match(r.data, /^-----BEGIN PGP PUBLIC KEY BLOCK-----/)
  assert.equal(f.calls.length, 1)
})

test('fingerprint lookup falls back to HKP and trims around the key block', async () => {
  const hkp = `https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0x${FPR}`
  const f = fakeFetch({ [hkp]: { body: 'info:1:1\n' + ARMORED + '\ntrailing junk' } })
  const r = await lookupKey({ fingerprint: FPR }, { fetch: f })
  assert.deepEqual(r.source, { kind: 'hkp', ref: 'https://keyserver.ubuntu.com' })
  assert.ok(r.data.trim().endsWith('-----END PGP PUBLIC KEY BLOCK-----'))
  assert.equal(f.calls.length, 2)
})

test('email lookup: WKD advanced, then direct, returns binary as base64', async () => {
  const w = wkdUrls('priya@example.org')
  const f = fakeFetch({ [w.advanced]: new Error('getaddrinfo ENOTFOUND'), [w.direct]: { body: BINARY } })
  const r = await lookupKey({ email: 'priya@example.org' }, { fetch: f })
  assert.equal(r.format, 'binary')
  assert.deepEqual(r.source, { kind: 'wkd', ref: 'priya@example.org' })
  assert.deepEqual(Buffer.from(r.data, 'base64'), BINARY)
  assert.deepEqual(f.calls, [w.advanced, w.direct])
})

test('nothing found: one clear message naming every place tried', async () => {
  const f = fakeFetch({ [`https://keys.openpgp.org/vks/v1/by-fingerprint/${FPR}`]: { status: 500, body: 'oops' } })
  await assert.rejects(lookupKey({ fingerprint: FPR }, { fetch: f }), (err) => {
    assert.equal(err.status, 404)
    assert.match(err.message, /keys\.openpgp\.org: HTTP 500/)
    assert.match(err.message, /keyserver\.ubuntu\.com: not found/)
    return true
  })
})

test('responses that are not keys, or too large, are rejected', async () => {
  const vks = `https://keys.openpgp.org/vks/v1/by-fingerprint/${FPR}`
  const hkp = `https://keyserver.ubuntu.com/pks/lookup?op=get&options=mr&search=0x${FPR}`
  const f = fakeFetch({ [vks]: { body: '<html>captcha</html>' }, [hkp]: { body: 'x'.repeat(5000) } })
  await assert.rejects(lookupKey({ fingerprint: FPR }, { fetch: f, maxBytes: 4096 }), /not a key.*too large/)
  const w = wkdUrls('a@example.org')
  const g = fakeFetch({ [w.advanced]: { body: 'hello' } })
  await assert.rejects(lookupKey({ email: 'a@example.org' }, { fetch: g, servers: [] }), /not a key/)
})
