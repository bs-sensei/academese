<div align="center">
  <img src="./ui/academese.png" alt="Academese" width="600" />
</div>

A peer-to-peer platform based on [Pears](https://pears.com) designed to revolutionize how academic journals host documents to reduce the cost of open-access. Disclaimer: This is currently in ALPHA and is almost entirely slop. I'm not normally a web-developer, so this is a proof of concept I hope I can get some good collaborators to work with to make this idea shine. PRs welcome. Rewrites in _not node.js_ are always welcome lmao. Note, a good chunk of this readme is AI-generated, but once I start testing this more and getting more PRs, I'll clean it up.

If you're an academic who isn't interested in all the weird stuff I had to setup to get this working, [click here](README-academics.md) to read a high-level overview of why you may want to use this. 

## The idea: distribute journal manuscript hosting/storage costs while maintaining a central trust authority to facilitate peer-review.
We need to keep a central source of authority that is divided among members to facilitate transparent peer-review through cryptographic key-signatures, and allow this app to both host and connect to other journals so subscribers get a list of journals of interest. Editors can keep track of multiple journals if needed.

## The basic Architecture. 
- **Files** live in a single-writer **Hyperdrive** that only the admin can write to. Submission and review happen outside the system (email, a web form), and publishing means the admin writes the file to the drive.
- **Comments and ratings** live in an **Autobase** shared by everyone. Its `apply` function (`lib/protocol.js`) is the gate. Every peer runs the same function, so every honest peer ends up with the same view.

## Desktop app

The Pear desktop app is in [`desktop/`](desktop/README.md). It runs the same page and shelf logic as the web version, with a first-run screen to create or join a shelf (and more later). Start there if you're sharing with friends. The web version below is handy for development.

## Try the web UI first (no install needed)

```sh
node web.js --demo                # you are the shelf owner, Sam
node web.js --demo --as priya     # a member (also: marcus)
node web.js --demo --as guest     # someone who hasn't been added yet
node web.js --demo --size 2000    # how many generated articles (default 300)
```

Open http://localhost:4747. The demo has two shelves: Sam's, which you see as `--as`, and Rosa's, where you're a reviewer (or the editor, if you started as a reviewer). Switch between them from the shelf name at the left of the issue line. The demo is saved in `./data/demo`, so changes survive restarts (`--fresh` starts over). Several demo processes can share it: run `--as owner` on one port and `--as priya --port 4748` on another, and they stay in sync like two peers. Demo mode uses the real gate (`lib/protocol.js`) with in-memory storage, five hand-written sample manuals as example pdfs and a few hundred generated ones, so refusals behave exactly as they will on the network. The demo doesn't use the network.

## The journal design

The app is laid out with the features required for a peer-reviewed journal:
- The archive is a table of contents grouped into volumes by the year in each article's BibTeX entry.
- Everything hosted is an article, with a volume and article number (its place in publication order) and the people who signed it as its authors. Each author's name carries a mark showing whether their signature checked out on your computer.
- Each hosted article's page has page 1 as Figure 1, a details list with the article's BibTeX entry beside it, and a right-hand rail with the download, reader rating and a ready-made citation (Copy BibTeX, or Copy as text).
- Changes from other copies update the page in place. Only the parts showing data are redrawn, so a comment you're writing, an edit form, or the publish form is never cleared.
- The owner is the administrator and one of many editors and the Manage page is the Editorial office. Members are editors, reviewers, or simply readers, and the editors and reviewer's comments make up each article peer review.
- Peer review and submissions are conducted via e-mail. Editor work and submission for final review is handled democratcially with at least 2 editors' reviews required to publish a manuscript without the admin's approval.

## Signatures from authors (OpenPGP)

Each article can carry detached OpenPGP signatures from the people who wrote or submitted it, one per signer. Signers are identified by their key's fingerprint, which links to their Keyoxide profile and to the keyserver or domain the key came from.

**For authors.** Sign the exact file you're sending, and send the signature along with it:

```sh
gpg --armor --detach-sign article.pdf          # writes article.pdf.asc
gpg --keyserver hkps://keys.openpgp.org --send-keys YOUR_FINGERPRINT
```

Publishing your key to keys.openpgp.org (and confirming your email there), or in your domain's Web Key Directory, lets the owner find it automatically. Adding `proof@ariadne.id` notations to your key gives you a Keyoxide profile that links the key to your other accounts. Kleopatra and other OpenPGP tools can make detached signatures too.

**For the admin/editors.** Attach the `.asc` or `.sig` files when publishing, under "Signatures from the authors", or later with **Add signatures** on a article. For each signature, your page:

1. reads which key made it;
2. finds that key: an attached key file first, then keys.openpgp.org (VKS), then keyserver.ubuntu.com (HKP), then the author's own domain (WKD) if you give their email;
3. checks the signature against the file with OpenPGP.js;
4. refuses it unless it matches and the key isn't revoked.

The signature and the signer's public key are then stored in the drive (`/signatures/...` and `/keys/<FINGERPRINT>.asc`), so articles can be checked offline, peer to peer. Private keys are refused if attached by mistake. Republishing a article with new bytes removes its old signatures, because they can't vouch for the new file. This prevents unauthorized edits from anyone and while this feature is currently optional, I suspect I will make it a requirement in the future sometime.

**For everyone.** Opening a article checks its signatures on your own computer, automatically for files up to 20 MB and with a button for larger ones. The owner's word isn't trusted; the shelf only tells you which fingerprint to expect, and the stored key must have exactly that fingerprint. Each signer shows one of these statuses:

| Status | Meaning |
|---|---|
| Valid signature | The file is exactly what this key signed. |
| Valid, key expired since | Signed while the key was valid. It has expired since. |
| Key revoked | The signer revoked this key. Shown in red if the reason was compromise. |
| Doesn't match this file | The file was changed after signing, or the signature belongs to another file. |
| Made by a different key / Stored key doesn't match | The signature and key don't belong together. |

**Check keyservers** fetches the signer's current key and checks the signature again, which catches a revocation published after the article was signed. If the keyserver has a newer copy, the owner can store it for everyone. Identity claims on a key are listed, but Keyoxide does the checking; follow "Keyoxide profile".

Key lookups run in Node: the web server, or the desktop app's main process. Set `MANUAL_SHELF_KEYSERVERS=vks:https://...,hkp:https://...` to use other keyservers. Lookups by email only go to public domain names, never IP addresses or local network names.

OpenPGP.js (LGPL-3.0-or-later) is copied into `ui/vendor/openpgp` by `npm install`. Without it, the page says it can't check signatures rather than guessing.

# Other usage information:

## Editors, sign-off and takedowns

A shelf has one **administrator**, any number of **editors**, **reviewers** (who comment and rate) and **seeders** (always-on copies) and readers who use this app but don't want to comment. The administrator is an editor too.

- **Publishing takes two editors.** While you're the only editor, what you publish goes live at once. As soon as there's a second editor, every new article (yours included) is a proposal until another editor signs off on the same file. Members' copies never download a proposal. Editors check their copy against the proposal's SHA-256 fingerprint (send it to them by email), or read it in the app, before **Sign off**. Any editor can **Turn down** a proposal.
- **Each editor publishes from their own drive.** Readers see one archive; behind it, each article is pinned to the exact version (and fingerprint) the editors approved, so nobody can swap a published file afterwards. Editors who signed off keep hosting what they approved.
- **Takedowns are quick; bringing an article back is not.** Any editor can take an article down: it disappears from the archive and every honest copy deletes its data. It comes back when its proposer and another editor both ask, or when the administrator restores it. Only the administrator can **Revoke** outright.
- **Editors** (and the administrator) manage reviewers. Only the administrator adds or removes editors and seeders, and chooses which editors **confirm the log** (Autobase indexers). Give that to editors who are often online, plus a seeder: the log keeps settling as long as most of them are reachable now and then.

## Succession plans for admins who want to step down 

- **One administrator at a time.** In the Editorial office, the administrator names a **successor** (an editor) and can **Hand over the administrator role** to any editor; they stay on as an editor. Whoever settles your affairs can do this from your computer in the event of your death, or if you get sick of being the admin of an academic journal...which could also hypothetically happen.
- **Dead man's switch (optional).** If it's on, the administrator's copy checks in by itself while it's open. If a seeder's clock shows no check-in for the waiting period (60 days by default, 7 at least), the role passes to the successor. Time comes only from seeders: one editor with a wrong clock can't trigger it, a seeder that was offline can't make the administrator look absent, and a seeder's clock can move at most two days per report. Without a seeder, the switch can't act.

## Seeders (an always-on copy, e.g. on a VPS) so you don't need to keep your laptop on.

```sh
npm install
node seed.js --storage ./data/seeder --join <shelf key>    # repeat --join for more shelves
```

It downloads every approved article from every editor's drive and keeps sharing it. It prints a **seeder key** per shelf: the administrator adds it under **Editorial office → Seeders**. From then on it also helps confirm the log and keeps the clock for the dead man's switch. It can't publish, comment, or change anything else. Later runs need only `--storage`.

### Public website, indexing and DOIs

A seeder can also publish a journal as an ordinary website that Google Scholar can index (with `citation_*` meta tags, abstracts and PDFs), once the administrator turns it on under **Editorial office → Journal details**:

```sh
node seed.js --storage ./data/seeder --join <journal key> --site ./public --serve 8080
```

Editors can get a free DOI for an article from Zenodo with **Get a DOI from Zenodo** on its page; the DOI goes into the article's BibTeX. See [docs/publishing.md](docs/publishing.md) for hosting options (Caddy, GitHub Pages), what DOAJ and Scopus ask for, and how the Zenodo deposit works.

Anyone can also keep full copies in the app: **All shelves → Keep a full copy of every article** (or `--mirror` for web.js). By default a copy keeps previews plus the articles you open.

## Peer review and the People page

Peer review happens by email; the app keeps track of who to ask and records the signatures.

- **Your public key.** Each member adds their OpenPGP public key (**Your public key** at the top of the page). The name and email shown to editors are the ones in the key, read in the page as `gpg` would, and everyone on the shelf can download it (as from a keyserver).
- **People** (editors only) lists everyone on the shelf, filterable by role, with each person's key (their name downloads the `.asc`), email, and reviews. Choose an article and **Pick at random**: it leaves out people who reviewed or were asked in the last N articles, the article's proposer and authors, and (optionally) anyone without a key. **Copy their emails**, then **Mark as asked** so other editors don't ask the same people. Close requests when the review is in. **Export as CSV** for a spreadsheet.
- **Signatures by role.** When adding signatures to an article, say whether they're from its **Authors**, **Editors** or **Peer reviewers**. The article page groups them, names editors and peer reviewers under the byline, and every signer's name downloads their public key, next to a link to the signature file, so anyone can check with `gpg --verify`.

## Several shelves in one app

One copy of the app can edit and follow any number of shelves. The shelf name at the left of the issue line opens a menu of them, with your role on each and a dot on any shelf that changed while you were elsewhere. **All shelves** lists them with their keys, and lets you rename one (the name is only for you), add a shelf (start a new one or join by key), or take one off the list.

- **Separate shelves stay separate.** Each has its own storage folder, Autobase, drive and network swarm, and you have a separate writer key on each, so editors can't link your activity across shelves. Editing one shelf and reviewing another works the same as before; the Editorial office appears only on shelves you edit.
- **Leaving keeps the data.** Taking a shelf off the list closes it but leaves its folder on disk. Joining it again with its key reopens that folder, so an editor who removes their own shelf by mistake is still its editor when they add it back.
- **Links name the shelf:** `#<shelf id>/<article path>`, where the id is the first 16 characters of the shelf key. Older links without an id open on the last shelf you used.
- **Under the hood:** `lib/shelves.js` keeps the list and routes `/api/s/<shelf id>/…` to each shelf's copy of the API in `lib/api.js`; `/api/shelves` lists, adds, renames and removes. Live updates name the shelf they're about. The list is saved in `<storage>.json` (web) or `shelf/shelf.json` (desktop); a single-shelf config from an older version becomes the first entry and keeps its data where it was.
- **Cost:** one swarm per shelf, so each shelf you follow keeps its own network connections. That's fine for a handful; sharing one swarm across shelves is a possible later optimization.

## BibTeX

Each article is described by one BibTeX entry, and nothing else: there are no separate title, submitter or date fields. The editor pastes the entry (or loads it from a `.bib` file, picking one entry from a whole library) when publishing, and can replace it later with **Edit BibTeX**. The parser (`lib/bibtex.js`, shared by the page and the server) handles `@string` macros, month macros, `#` joins, nested braces, quoted values and LaTeX accents, and points to the line of any problem as you type.

- The entry is required and needs a `title`. Its title is the article's title, its `year` is the article's volume, and its authors are the byline. Authors who also signed get their verification mark; signers not in the entry are listed after them.
- **Cite this article** renders the entry in the shelf's author-date style: `Authors (Year, Month). Title (Edition ed.). Publisher. https://doi.org/…`. Standalone works (articles, books, reports) have italic titles; articles and chapters italicise the journal or book instead. A corporate author that is also the publisher is named once. **Copy BibTeX** copies the entry; **Copy as text** copies the rendered citation.
- The server stores the entry tidily formatted, and the gate limits it to 16 KB.
- Search finds articles by BibTeX author and publisher too.
- Articles published before the shelf used BibTeX keep working: readers get a generated `@article` from the title, signers, and shelf location until the editor adds the real entry. Their old submitter and date fields are no longer shown or searched (the date still places them in a volume).

## Finding articles

- **Search** matches words in the title, the BibTeX authors and publisher, signers, and the file name. Every word must match somewhere, case and accents are ignored, and matches are highlighted. Press `/` to jump to the search box and the arrow keys to move through results.
- **Volume** filters by the BibTeX year. The counts next to each year follow the current search.
- **Sort** by newest or oldest (BibTeX year and month), title, highest rated, most comments, or recently added. The list is split by colored dividers for the year, letter or star rating, and the divider stays pinned while you scroll.
- The list loads 60 at a time as you scroll. Each article has its own link (`#/articles/...`), so the back button and bookmarks work.

## Previews

Selecting a article shows page 1. When the owner publishes a PDF, their browser renders page 1 with pdf.js (included in `ui/vendor/pdfjs`, so no CDN is needed), records the page count, and stores a small WebP image in the drive next to the article. Articles published before this existed get a preview the first time the owner opens them.

Friends download all the small previews when they join, but a full article only when they open it. A friend with plenty of disk can run with `--mirror` to download and seed everything. Image files are shown as themselves; other file types show their extension.

## Run it for real

```sh
npm install
npm test                                   # everything, including OpenPGP.js against GnuPG-made signatures

# You (the first run creates a shelf and makes you its editor)
node web.js --storage ./data/admin --name Sam

# A friend, on their machine
node web.js --storage ./data/priya --join <shelf key printed in your terminal>
```

Add more shelves from the page (**All shelves → Add a shelf**), or start with `--join` again to add another by key.

Your friend's page shows their key in a notice at the top. They send it to you, and you paste it into **Editorial office → Reviewers**. Publishing and removing reviewers are also on that page. The page updates live when other peers make changes.

Later runs need only `--storage`, because the list of shelves is saved to `<storage>.json` (each shelf's data goes in `<storage>/shelves/`). Use `--port` if 4747 is taken. The terminal client (`node cli.js`, same flags) still works and uses the same storage; with several shelves, pick one with `--shelf <first characters of its key>`.

### Web UI safety notes

The server holds your signing key, so it binds to `127.0.0.1` only and refuses requests whose `Host` isn't localhost (this blocks DNS rebinding). Every write requires an `X-Article-Reviews: 1` header. A malicious website you visit can't send that header to localhost without a CORS preflight, and the server never approves one. Uploaded files are served with `nosniff`, and everything except PDFs gets a sandboxing CSP, so an uploaded SVG can't run script against the app.

## What the gate enforces

| Operation | Who | Checks |
|---|---|---|
| `init` | first writer only | sets the administrator (and their drive); any later `init` is refused |
| `add-editor` / `remove-editor`, `add-seeder`, `set-indexer` | administrator | valid key; editors start as non-indexers; seeders confirm the log; removing an editor makes them a reviewer |
| `add-writer` / `remove-writer` | editors | valid key; editors add and remove reviewers; only the administrator removes editors and seeders; the administrator can't be removed |
| `register-drive` | editors | one drive per editor, not already someone else's |
| `publish-file` | editors | path, BibTeX (16 KB), size, preview and pages as before; names the editor's own drive, its version and the file's SHA-256; goes live at once only while there's a single editor, otherwise waits as a proposal |
| `approve` / `withdraw` | editors | the fingerprint must match the proposal; a different editor from the proposer; live once two have signed off |
| `suspend` / `revoke` / `restore` | editors / administrator / editors | any editor takes an article down; the administrator revokes; restoring takes the proposer and another editor, or the administrator |
| `update-file` | editors | as `publish-file`'s details; any field not sent stays as it was |
| `add-signature` / `remove-signature` | editors | fingerprint, armored paths, signer, source, and a role (`author`, `editor`, `reviewer`); stored in the adding editor's drive; removable by them or the administrator |
| `set-succession` / `transfer-admin` / `checkin` | administrator | the successor must be an active editor; the waiting period is 7–3650 days; handing over makes the old administrator an editor |
| `witness` | seeders | the clock only moves forward, by at most two days per report, and the administrator counts as seen at the first report after any sign of them |
| `set-profile` | everyone on the shelf | a public key (never a private one), up to 32 KB, its fingerprint, and the name and email it carries |
| `review-request` / `review-request-close` | editors | the reviewer is on the shelf; a title |
| `set-template` / `remove-template` | editors | an author template: an id, a name (100 characters), a format from a fixed list (LaTeX, Word, ODT, Markdown, R Markdown, Quarto, Sweave, Org, Typst, BibTeX style, CSL, other), a note (1000), a file under `/templates/<id>/` in the editor's own drive with its SHA-256 and size (50 MB at most); 60 templates at most |
| `set-journal` | administrator | the journal's public details: title, description, publisher, ISSN (1234-567X), contact email, license (from a fixed list), peer review and ethics statements, public website on/off and its address (http/https), Zenodo community; fields not sent stay as they were |
| `comment` / `rate` | active members | the article is live; text is 1–2000 chars; stars are 1–5; one rating each |
| `hide-comment` | the comment's author, or an editor | the comment exists (it's soft-hidden, never deleted) |

Version 1 operations (`set-drive`, `unpublish-file`) are still accepted, so an existing shelf's history replays the same. Every copy must run version 2 before anyone uses the new operations.

Some design rules worth keeping if you extend it:

1. **Identity comes from `node.from.key`**, the writer core that signed the block. Fields in the payload such as `author` are ignored, and the tests check this.
2. **`apply` reads only state it wrote itself.** It doesn't use clocks, the network, or the Hyperdrive. Autobase can reorder nodes and replay `apply`, so any outside input would make peers diverge. This is why publishing a file appends a `publish-file` op to the Autobase: the gate can't check the drive directly.
3. **`apply` never throws on bad input.** Refused ops are written to `reject!…` in the view instead. If `apply` threw, it would stall every peer.
4. **The admin is defined from the log, not from config.** No one can be added before an admin exists, so the first `init` can only come from the bootstrap writer.

## Scaling notes

- **Listing cost doesn't grow with comments.** The gate keeps comment and rating totals per article, so building the list reads each article once.
- **Search runs on the server, over an in-memory index** that rebuilds after each change. 300 articles take about 4 ms. Thousands are still instant. Past tens of thousands, keep sorted indexes in the view itself (for example `byyear!<year>!<path>`) instead.
- **The browser only holds what it has shown:** one page of results at a time, and up to 60 preview images.
- **Changing `apply` is a coordinated upgrade.** Every peer must run the same gate code, and existing views aren't rebuilt when the code changes. If you have data from an earlier version of this test app, start with fresh storage.

## Things the app currently glosses over

- **The admin is the only indexer.** Members' writes show up right away, but they're only finalized when the admin's peer is online and acks them. If you lose the admin's storage, no one can ever add or remove members again. Back up `./data/admin`. A multi-admin version would add more indexers, or put an admin-set check in `apply`.
- **Revocation isn't retroactive.** Removing a member stops their future writes. A write that happened at the same time as the removal may still be ordered before it, and their earlier comments stay (the admin can hide them).
- **Timestamps are claimed by the client.** Use them for display only. Comments are ordered by their position in the linearized log.
- **Read access is the base key and the drive key.** Anyone who has them can read everything. If you need privacy, pass `encryptionKey` to Autobase and use an encrypted drive.
- **Availability.** The data only exists while someone is online. Add a blind peer (`blind-peering`) to keep it available.
- **Pear.** This is plain Node built from the same modules Pear uses. For a Pear desktop app, keep `lib/protocol.js` and `lib/queries.js` as they are, move `lib/app.js` into the Bare worker (swapping `node:` imports for `bare-*`), and reuse `ui/index.html` in the Electron window, replacing its `fetch` calls with IPC to the worker.

## Layout

```
lib/protocol.js   the gate (apply), no dependencies
lib/queries.js    read helpers over the view
lib/app.js        ReviewApp: Corestore + Autobase + Hyperdrive + Hyperswarm
lib/catalog.js    search index: text search (titles, BibTeX authors and publishers, signers), year filter, sorting, paging
lib/bibtex.js     BibTeX parser, formatter and citation renderer (served to the page as /bibtex.mjs)
lib/keylookup.cjs find signers' keys: VKS, HKP, WKD (Node only)
ui/pgp.mjs        signature checking with OpenPGP.js (runs in the page and in tests)
test/fixtures/pgp real keys and signatures made with GnuPG
lib/demo-app.js   in-memory ReviewApp stand-in for --demo and tests
lib/api.js        every /api route, shared by the web server and the desktop worker
lib/server.js     HTTP adapter for api.js + live updates (server-sent events)
lib/rpc-host.js   desktop: worker side of the main <-> worker link
lib/app-ops.js    operations shared by ReviewApp and DemoApp (roles, sign-off, takedowns, succession…)
seed.js           headless seeder for a VPS; --site builds the public website
lib/site.js       the public website's pages (Highwire citation tags, sitemap), from a journal
lib/site-writer.js  writes it to a folder, only what changed (Node only)
lib/site-server.js  a small static server for it, seed.js --serve (Node only)
lib/zenodo.cjs    deposit an article on Zenodo for a DOI (Node only)
lib/shelves.js    the list of shelves: opens each, routes /api/s/<id>/… to it, add/rename/remove
lib/shelf-worker.js  desktop: the shelf list, served over rpc-host
desktop/          the Pear desktop app (see desktop/README.md)
ui/index.html     the page (no build step)
ui/vendor/pdfjs   pdf.js 6.2 (Apache-2.0) for page-1 previews
ui/vendor/fonts   Crimson Text and Source Sans 3 (SIL OFL), subset for offline use
web.js / cli.js   entry points
```
