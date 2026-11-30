# Publishing openly: a public website, indexing and DOIs

An Academese journal normally lives only on its members' computers, readable by anyone with its key. This guide covers going further: a public website that search engines and indexes can read, and DOIs for articles.

Both are optional and both make articles public. Turn them on only for work you have the right to publish openly, which for most journals means the authors agreed to the journal's license.

## 1. Fill in the journal's details

In the app, the administrator opens **Editorial office → Journal details** and fills in:

- **Title, publisher, contact email.**
- **ISSN (online).** DOAJ and Scopus both require one. It's free in the US from the Library of Congress through ISSN Uplink; elsewhere, apply to your country's national ISSN centre. Most centres want to see the journal online first, so you can set up the website before you have one.
- **License.** CC BY 4.0 is the usual choice for open-access journals. Zenodo deposits use this license, so it must be an open one before editors can get DOIs.
- **Aims and scope, peer review process, publication ethics.** They appear on the website's About page, and DOAJ and Scopus look for them.
- **Public website:** tick **Publish this journal as a public website** and enter the address it will have.
- **Zenodo community** (optional): see section 4.

Under that form, **Ready for indexing?** lists what's still missing.

Each article's BibTeX entry should have an **`abstract`** field. Google Scholar skips article pages that have no abstract. `keywords`, `volume`, `number` and `pages` are used if present; otherwise an article's volume is its year, as in the app.

## 2. Build the website on the seeder

The seeder (`seed.js`, on an always-on machine) already keeps a full copy of every article. Add `--site` and it also writes the journal's website to a folder, then keeps it up to date:

```sh
node seed.js --storage ./data/seeder --join <journal key> --site ./public
```

The folder holds:

| Path | What it is |
|---|---|
| `index.html` | every live article, newest volume first |
| `about.html` | aims and scope, editorial board, peer review, ethics, license, ISSN |
| `articles/<n>/index.html` | one page per article: title, authors, abstract, a download link, the citation, and `citation_*` meta tags for Google Scholar |
| `articles/<n>/<file>.pdf` | the approved file, byte for byte |
| `articles/<n>/cite.bib` | the article's BibTeX |
| `sitemap.xml`, `robots.txt` | for crawlers (the sitemap needs the website's address) |

`<n>` is the article's number in the journal. It never changes, so links keep working.

The site updates a few seconds after anything changes in the journal:

- A newly approved article appears once the seeder has its file.
- A taken-down article disappears, file and all.
- If the administrator turns the website off, everything the seeder wrote is deleted.

The seeder only ever touches files it wrote itself (it keeps a list in `.academese-site.json`), so the folder can also hold a `CNAME` file or a `.git` directory.

For a seeder that follows several journals, give each its own folder, prefixed with the start of its key:

```sh
node seed.js --storage ./data/seeder --site 4c1ea9f2=./sites/repair --site 9b07c311=./sites/methods
```

## 3. Put it on the web

Choose one of these three options.

### Option A: the seeder serves it

```sh
node seed.js --storage ./data/seeder --site ./public --serve 8080
```

This serves the folder on port 8080. For a real address with HTTPS, put [Caddy](https://caddyserver.com) in front of it. Caddy gets the certificate by itself. In `/etc/caddy/Caddyfile`:

```
journal.example.org {
  reverse_proxy 127.0.0.1:8080
}
```

You can also skip `--serve` and let Caddy serve the folder directly:

```
journal.example.org {
  root * /home/you/academese/public
  file_server
}
```

### Option B: GitHub Pages (no server, no domain)

Make the folder a git repository that publishes to GitHub Pages, then let the seeder push after each change:

```sh
cd public && git init && git remote add origin git@github.com:you/journal.git && cd ..
node seed.js --storage ./data/seeder --site ./public \
  --on-build "git add -A && git commit -qm 'Update the journal' && git push -q origin HEAD:main"
```

The website's address is then `https://you.github.io/journal`; enter it under Journal details. `--on-build` runs in the site folder after every change. `$ACADEMESE_SITE` and `$ACADEMESE_JOURNAL` hold the folder and the journal's key. GitHub Pages suits small and medium journals. Mind its size limits if you publish large PDFs.

### Option C: any other static host

Netlify, Cloudflare Pages, an institutional web server: anything that serves a folder of files works. Use `--on-build` to upload after each change, or sync the folder on a schedule.

## 4. DOIs from Zenodo

[Zenodo](https://zenodo.org) is CERN's free research repository. Every record published there gets a DOI. From an article's page, an editor chooses **Get a DOI from Zenodo** in the right-hand column. Academese then:

1. creates a Zenodo record and uploads the article's file;
2. fills in the title, authors, abstract, keywords, date, license and journal from the BibTeX and the journal's details;
3. publishes the record, which registers the DOI;
4. adds `doi = {…}` to the article's BibTeX, so citations, the website and `citation_doi` all carry it.

Each editor uses their own Zenodo account:

1. Sign in to zenodo.org.
2. Open your name → **Applications** → **Personal access tokens**.
3. Create a token with the `deposit:write` and `deposit:actions` scopes.
4. Paste the token into the panel.

It goes to Zenodo with that one request. If you tick **Remember it on this computer**, it's also kept in this copy of the app (never in the journal, so other members never see it).

Things to know:

- **Publishing on Zenodo is public and permanent.** A record can be corrected afterwards on zenodo.org, but not deleted. The panel asks you to click twice.
- **Try the sandbox first.** Tick **Try it on the Zenodo sandbox**. It uses sandbox.zenodo.org, which needs its own account and token. Its DOIs don't resolve, so nothing is added to the BibTeX.
- **Community.** If the journal has a Zenodo community (create it on zenodo.org, then enter its identifier under Journal details), deposits are submitted to it, so the journal's records appear together. The community's curators may need to accept each one.
- **The DOI prefix is Zenodo's** (`10.5281/zenodo.…`), not the journal's own. For DOIs under your own prefix, join Crossref (directly or through a sponsor such as a university library) and add each DOI to the article's BibTeX with **Edit BibTeX**. The website and citations pick it up the same way.
- If something fails halfway, the error says where the unfinished draft is on Zenodo. Finish or delete it there before trying again.

## 5. Indexes

- **Google Scholar** finds the site by itself once it's public and linked from somewhere. You can speed this up by linking it from your institution's pages. It reads the `citation_*` tags and wants an abstract on every article page.
- **DOAJ** (free to apply) needs an ISSN shown on the website, an editorial board, a stated license and peer review process, at least five research articles a year, and for a new journal either more than a year of publishing or at least ten articles.
- **Scopus** needs peer review with a public description of it, a public publication ethics and malpractice statement, English abstracts and titles, regular publication, and an English home page. Its review takes months. Check its current criteria before you apply.

**Ready for indexing?** in the Editorial office tracks the parts that Academese can see.

## What Academese doesn't do (yet)

- **OAI-PMH**, the protocol some aggregators harvest from, needs a live server that answers queries. A static site can't provide it. Zenodo provides OAI-PMH for the records deposited there, which covers much of the same ground.
- **Crossref deposits** aren't automated. Register DOIs with Crossref's own tools and paste them into the BibTeX.
- **Several journals behind one `--serve` port** aren't supported. Use Caddy with one site block per folder.
