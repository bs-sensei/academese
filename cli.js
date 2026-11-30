#!/usr/bin/env node
// Interactive terminal client.
//
//   Admin (first run creates the base):  node cli.js --storage ./data/admin --name me
//   Friend:                              node cli.js --storage ./data/alice --join <baseKey>
//
// The base key is remembered next to the storage dir, so later runs need only --storage.
// If the web UI has added several shelves there, pick one with --shelf <first characters of its key>
// (default: the first in the list).
import fs from 'node:fs/promises'
import nodePath from 'node:path'
import readline from 'node:readline/promises'
import { parseArgs } from 'node:util'
import { ReviewApp } from './lib/app.js'

const { values: args } = parseArgs({
  options: {
    storage: { type: 'string', default: './data/default' },
    join: { type: 'string' },
    name: { type: 'string' },
    shelf: { type: 'string' }
  }
})

const root = args.storage.replace(/\/+$/, '')
const configPath = root + '.json'
const config = await fs.readFile(configPath, 'utf8').then(JSON.parse).catch(() => ({}))
let storage = root
let bootstrap = args.join || null
const list = Array.isArray(config.shelves) ? config.shelves : null
if (list && !args.join) {
  const entry = args.shelf ? list.find((e) => e.key.startsWith(args.shelf.toLowerCase())) : list[0]
  if (!entry) throw new Error(args.shelf ? `No journal starting with ${args.shelf} in ${configPath}.` : `No journals in ${configPath} yet; use --join, or add one in the web UI.`)
  storage = nodePath.join(root, entry.dir)
  bootstrap = entry.key
} else if (list && args.join) {
  const entry = list.find((e) => e.key === args.join.trim().toLowerCase())
  if (!entry) throw new Error('With a journal list in place, join new journals from the web UI (Add a journal).')
  storage = nodePath.join(root, entry.dir)
} else {
  bootstrap = bootstrap || config.baseKey || null
}

const app = new ReviewApp(storage, { bootstrap, name: args.name })
await app.ready()
// A single-shelf setup keeps the old format, which the web UI reads as its first shelf.
if (!list) await fs.writeFile(configPath, JSON.stringify({ baseKey: app.key }, null, 2))

app.base.on('writable', () => console.log('\n✓ You are now a writer. You can comment and rate.'))

console.log(`
Base key:    ${app.key}
Writer key:  ${app.writerKey}
Role:        ${await app.role()}
${bootstrap ? '' : '\nShare the base key with friends. They send you their writer key; run: add <key> <name>\n'}
Type "help" for commands.`)

const HELP = `
  whoami                       base key, your writer key, role
  files                        published manuals with average rating
  comments <path>              comments on a file (add "all" to include hidden)
  comment <path> <text...>     post a comment
  rate <path> <1-5>            rate a file (re-rating replaces your previous one)
  hide <authorKey> <id>        hide a comment (your own, or anyone's if admin)
  get <path> <localDest>       download a manual from the drive
  members                      list members
  rejects                      ops the gate refused (debugging)
 admin:
  add <writerKey> <name>       grant write access
  remove <writerKey>           revoke write access
  publish <file> [title...]    put a file in the drive and open it for comments
  unpublish <path>             close a file to new activity and remove it from the drive
  quit`

const commands = {
  help: () => console.log(HELP),
  whoami: async () => console.log({ base: app.key, writer: app.writerKey, role: await app.role() }),
  files: async () => {
    const files = await app.files()
    if (!files.length) return console.log('(no published files yet)')
    for (const f of files) {
      const avg = f.average === null ? '—' : f.average.toFixed(1) + '★'
      console.log(`${f.path}  ${f.title ? `"${f.title}"  ` : ''}${avg} (${f.ratings})`)
    }
  },
  comments: async (path, all) => {
    const list = await app.comments(path, { includeHidden: all === 'all' })
    if (!list.length) return console.log('(no comments)')
    for (const c of list) {
      const when = c.ts ? new Date(c.ts).toLocaleString() : ''
      const flag = c.hidden ? ' [hidden]' : ''
      console.log(`- ${c.authorName} (${c.author.slice(0, 8)}…, id ${c.id}) ${when}${flag}\n  ${c.text}`)
    }
  },
  comment: async (path, ...words) => console.log('posted, id', await app.comment(path, words.join(' '))),
  rate: async (path, n) => { await app.rate(path, Number(n)); console.log('rated') },
  hide: async (author, id) => { await app.hideComment(author, id); console.log('hide requested') },
  get: async (path, dest) => {
    const data = await app.readFile(path)
    await fs.writeFile(dest, data)
    console.log(`wrote ${data.byteLength} bytes to ${dest}`)
  },
  members: async () => {
    for (const m of await app.members()) {
      console.log(`${m.key}  ${m.name}  ${m.role}${m.active ? '' : ' (removed)'}`)
    }
  },
  rejects: async () => {
    for (const r of await app.rejects()) console.log(`${r.from.slice(0, 8)}…  ${r.type}  → ${r.reason}`)
  },
  add: async (key, ...name) => { await app.addMember(key, name.join(' ')); console.log('added') },
  remove: async (key) => { await app.removeMember(key); console.log('removed') },
  publish: async (file, ...title) => {
    const path = await app.publishData(file.split(/[\\/]/).pop(), await fs.readFile(file), { title: title.join(' ') })
    console.log('published at', path)
  },
  unpublish: async (path) => { await app.unpublish(path); console.log('unpublished') }
}

const rl = readline.createInterface({ input: process.stdin, output: process.stdout })
rl.on('close', async () => { await app.close(); process.exit(0) })

while (true) {
  const line = (await rl.question('> ')).trim()
  if (!line) continue
  const [cmd, ...rest] = line.split(/\s+/)
  if (cmd === 'quit' || cmd === 'exit') break
  const fn = commands[cmd]
  if (!fn) { console.log('unknown command; try "help"'); continue }
  try {
    await fn(...rest)
    // Autobase applies our own appends locally; this just flushes anything pending.
    await app.base.update()
  } catch (err) {
    console.log('error:', err.message)
  }
}
rl.close()
