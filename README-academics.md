<div align="center">
  <img src="./ui/academese.png" alt="Academese" width="600" />
</div>

**Peer-to-peer journal software.** Run a peer-reviewed journal, or share your own work, from the computers your readers. There's no publisher in the middle, no server to rent, and no website to build, and you can manage and subscribe to other journals all in one spot.

---

## Why this exists

Scholarly publishing is, to put it bluntly, a racket. Researchers write the papers, review them for free, and often edit the journals for free, and then pay to publish (article processing charges commonly run to thousands of dollars per paper) or pay again, through their libraries, to read the result. Much of that money goes to infrastructure: servers, hosting, submission systems, websites, and the IT people to manage it all.

Academese removes the infrastructure. Journals live on their admin's/editor's, reviewer's, and reader's computers, which share it with one another directly, Peer to Peer. Each new reader adds a copy and helps share it, so there's nothing to scale and no bill that grows with your readership.

What's left is the part that was already done by volunteers: choosing and peer-reviewing what to publish.

## Who it's for

**Editors who want to start an independent journal**, or move one away from a commercial publisher, without charging authors or readers. Academese gives you an editorial office, peer review with verifiable cryptographic signatures, citations, an archive by volume, and a plan for what happens when you step down.

**Authors, labs and research groups who want to share their work** (papers, preprints, theses, lecture notes, technical reports) without registering a domain, paying for hosting or maintaining a website. Start a journal of your own work and send its key to whoever should read it, and submit it to another Academese hosted Peer-Reviewed journal when it's ready for publication!

## What it does

### For editors
- **An editorial office.** Publish articles, choose your reviewers, and see what's waiting for you, in one place.
- **No single editor can publish alone.** Once there are two editors, every article needs a second editor's sign-off on the exact file before it goes live. A compromised or careless editor can't slip something onto your journal by themselves (unless they're the admin...so don't do that).
- **Fast takedowns.** Any editor can take an article down at once, and every reader's copy deletes it. Bringing it back takes two editors, or the administrator.
- **Choosing peer reviewers fairly.** The People page lists everyone on the journal with their recent reviews. Pick an article and draw reviewers at random: it leaves out anyone who reviewed recently, is already reviewing, or wrote or proposed the article. Copy their emails, mark them as asked, export the list.
- **A journal that outlives its founder.** Name a successor and hand over the administrator role whenever you choose. Optionally, turn on a dead man's switch: if you're away for a set time, the role passes to your successor automatically (this needs a seeder, which keeps the clock).

### For authors and reviewers
- **Signatures anyone can check.** Authors, editors and peer reviewers sign the published file with their own OpenPGP keys. Each article shows who signed it and in what role, and every signer's name links to their public key. Readers can check every signature themselves with `gpg --verify`, without trusting the journal.
- **Proper citations.** Every article carries its BibTeX entry, shown beside the PDF. Readers can copy the BibTeX or a formatted citation in one click.
- **Discussion after publication.** Reviewers can comment on and rate published articles, and these stay attached to the article for every reader.
- **Indexable web-pages** for Google Scholar, Scopus, and Web of Science to crawl and index your work.
- **Zenodo based DOIs** for making sure people can easily find your work, both through the indexers and off platform.

### For everyone
- **An archive that feels like a journal:** volumes by year, search by title, author or publisher, and a built-in PDF reader.
- **Several journals in one app.** Edit one, review for another and read a third, and switch between them all in one cross-platform app.
- **Works offline.** Everything you've opened stays on your computer, and changes sync when you reconnect.
- **Desktop apps** for Windows, macOS and Linux, with light and dark themes.

## What it costs

- **Running a journal:** nothing beyond the computers you already have and their electricity costs.
- **Optional: one always-on computer (or raspberry pi).** For the journal to be available while you and your editors are offline, run the included *seeder* on any always-on machine. That can be a small rented server (a VPS, typically a few dollars a month) or a spare computer at home or in a department. It keeps full copies, shares them, and keeps the clock for the dead man's switch. It can also publish the journal as a public website. One seeder can serve many journals. 
- **No domain, hosting, database, or web configuration.** Everything, and I do mean everything, is completely Peer-to-Peer and operates via UDP-hole punching so you don't need a VPS, port forwarding, etc if you don't want to deal with all that.

## How it works, briefly

1. **An admin starts a journal.** The app creates it on their computer and gives them a *journal key*.
2. **Readers join with that key.** They can read straight away, and their copy fetches articles from whoever is online.
3. **The admin adds reviewers and editors.** Each person sends their own key, which identifies them and lets the journal accept their comments, reviews or sign-offs.
4. **Every copy checks every change against the journal's rules.** Nobody can publish without two editors' sign-off, or act under someone else's name. There's no central server to trust or attack.

Under the hood, Academese is built on [Holepunch's peer-to-peer stack](https://holepunch.to) (Hypercore, Autobase, Hyperdrive and Hyperswarm), the same technology behind the Keet messenger. The [technical reference](docs/how-it-works.md) has the details.

## Getting started

### Try it in two minutes

You need [Node.js](https://nodejs.org) 20 or newer.

```sh
npm install
node web.js --demo
```

Then open http://127.0.0.1:4747. The demo comes with two journals, sample pdfs (IIRC these are randomly generated product manuals), signatures and reviewers, and saves your changes between runs. Start it with `--fresh` to begin again.

### Install the desktop app

Check out the [releases page](https://github.com/bs-sensei/academese/releases) to download what you need. If you have issues, or trust issues with running precompiled software, feel free to follow the next instructions to build it from source.

From `desktop/`, run `npm install`, then `npm start` to try it or `npm run make` to build an installer for your system. The [desktop guide](desktop/README.md) covers building for Windows, macOS and Linux.

### Start a journal

1. Open Academese and choose **Start a new journal**. You become its administrator.
2. Open the **Editorial office**, copy the journal key, and send it to your readers in any way you want. Social media works fine.
3. When readers send you their own keys, add them as reviewers, and add at least one more editor.
4. Publish your first article: upload the PDF with its BibTeX entry. Once you have a second editor, it goes live when they sign off.
5. Optional but recommended: run a seeder (`node seed.js --join <journal key>`) on an always-on computer, and add it under **Editorial office → Seeders**.

### Share your own work

The same steps, with fewer people: start a journal, publish your papers, and send the key to colleagues. Add a co-author or colleague as a second editor if you want someone else to be able to publish, or to keep the journal running when you can't.

## Good to know

Academese is new, and a few things work differently from a website.

- **Readers need the app, unless you publish a website.** Inside Academese, articles are read in the app, so search engines can't see them. If you want Google Scholar and the open web to find your journal, turn on its public website: your seeder builds an ordinary website with an abstract page and a PDF for each article, set up for Google Scholar. See [docs/publishing.md](docs/publishing.md). This will require a bit of networking to get setup, including a VPS, hostname, etc.
- **Availability depends on who's online.** An article can be fetched whenever at least one copy that holds it is online. A seeder makes that "always". Multiple seeders are very cheap and add network redundancy.
- **Access is by key, not by account.** Anyone with the journal key can read the journal. Treat it like a private mailing-list address: share it with the people you mean to reach. It isn't encryption, and it isn't anonymity.
- **Free DOIs through Zenodo.** Editors can get a DOI for an article from Zenodo (CERN's free repository) with one button. The DOI goes into the article's BibTeX entry. For DOIs under your journal's own prefix, join Crossref and add them to the BibTeX yourself. Indexes such as DOAJ and Scopus have their own requirements, and the Editorial office shows which ones your journal meets.
- **Only publish what you have the right to share.** Peer-to-peer distribution is still distribution: your own work, open-licensed work, and work whose authors have agreed. The two-editor sign-off and takedowns are there to help you keep it that way. They aren't legal advice.
- **Back up the administrator's computer.** The administrator's copy holds the keys that make them administrator. Keep a secure backup, name a successor, or both.

## Questions

**Do I need to know how to code?**
No, not to use it. To build the installers yourself, you run a few commands, all of them listed in the [desktop guide](desktop/README.md). You may want to learn how to cryptographically sign things, but this is very simple with either the CLI or something like gpgsuite, and how to upload your keys to a keyserver like keyoxide or similar.

**What happens if the founding editor disappears?**
If they named a successor, turned on the dead man's switch, and the journal has a seeder, the administrator role passes automatically after the waiting period. Either way, the other editors can keep publishing, and every reader's copy keeps the archive.

**Can a rogue editor publish something we don't want?**
Not alone. Every article needs two editors to sign off on the exact same file, and any editor can take an article down immediately.

**How do readers know an article hasn't been altered?**
Each article is pinned to the exact file the editors approved, and the app refuses anything that doesn't match. The authors' and reviewers' signatures can be checked independently with standard OpenPGP tools.

**Can I run several journals?**
Yes. One copy of the app can edit, review and read any number of journals.

## More

- [How it works](docs/how-it-works.md): the technical reference, covering the rules every copy enforces, the data model, the API, and running and testing it.
- [Desktop app](desktop/README.md): running, building installers, icons, signing and updates.
