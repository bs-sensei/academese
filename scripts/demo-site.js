// Preview the public website without any peers: builds it from the demo
// journal (the same one `npm run demo` shows) and serves it.
//
//   node scripts/demo-site.js [--port 8080] [--out ./data/demo-site]
//
// It runs exactly the code a seeder with --site runs, on the demo's data.
import nodePath from 'node:path'
import { parseArgs } from 'node:util'
import { DemoApp } from '../lib/demo-app.js'
import { writeSite } from '../lib/site-writer.js'
import { createSiteServer } from '../lib/site-server.js'

const { values: args } = parseArgs({
  options: { port: { type: 'string', default: '8080' }, out: { type: 'string', default: './data/demo-site' }, size: { type: 'string', default: '20' } }
})
const port = Number(args.port)
const out = nodePath.resolve(args.out)
const app = await new DemoApp({ size: Number(args.size) }).ready()
// What the administrator would set under Editorial office → Journal details.
await app.setJournal({
  issn: '2049-3630',
  contact: 'editors@example.org',
  ethics: 'Conflicts of interest are declared by authors and reviewers.\n\nCorrections are published as new versions of an article.',
  site: { public: true, url: `http://localhost:${port}` }
})
const r = await writeSite(out, app, { log: console.log })
for (const w of r.warnings) console.log('note: ' + w)
createSiteServer(out).listen(port, '127.0.0.1', () => {
  console.log(`\nThe demo journal’s website (${r.articles} articles) is in ${out}`)
  console.log(`Open http://localhost:${port}/   (Ctrl-C to stop)`)
})
