# PGP test fixtures

These are real keys and signatures made with GnuPG 2.4.4, so the tests check OpenPGP.js against a second, independent implementation. Every key is a throwaway test key with no passphrase. The secret keys were discarded.

| Key | What it covers |
|---|---|
| Priya Patel, ed25519 | A normal signing key. Its user ID carries two Keyoxide claims (`proof@ariadne.id` notations). `priya.pub.gpg` is the same key in binary form, as WKD serves it. |
| Marcus Hale, ed25519 | The primary key can only certify. Signatures come from a separate signing subkey, so the signature names the subkey, not the primary key. `marcus.dishwasher.sig` is a binary (not armored) signature. |
| Dana Whitfield, RSA 3072 | Signed the manual, then the key was revoked. |
| Olaf Berg, ed25519 | Created 2024-01-01 with a 30-day expiry. Signed on 2024-01-15 while still valid, so the signature is good but the key has expired. |

`priya.wrong-file.asc` is a genuine signature by Priya over `espresso-machine.pdf`, filed as if it were for the dishwasher manual. Checking it against the dishwasher manual must fail.

`manifest.json` lists the result each pair should produce. `gpg --verify` agreed with every one of them when the fixtures were made.

The PDFs come from `makePdf()` in `lib/demo-app.js`, which is deterministic, so the demo's dishwasher manual is byte-for-byte this file. That's why the demo ships with real signatures that verify.

To make them again, set `GNUPGHOME` to an empty folder, then:

```sh
gpg --cert-notation 'proof@ariadne.id=https://fosstodon.org/@priya' --quick-gen-key "Priya Patel <priya@example.org>" ed25519 sign 0
gpg --quick-gen-key "Marcus Hale <marcus@example.net>" ed25519 cert 0 && gpg --quick-add-key <MARCUS_FPR> ed25519 sign 0
gpg --quick-gen-key "Dana Whitfield <dana@example.com>" rsa3072 sign 0
gpg --faked-system-time 20240101T000000 --quick-gen-key "Olaf Berg <olaf@example.com>" ed25519 sign 30d
gpg --local-user <FPR>! --armor --detach-sign --output name.file.asc file.pdf
# Dana's revocation: import the certificate GnuPG saved in openpgp-revocs.d/ (strip the leading ':')
```
