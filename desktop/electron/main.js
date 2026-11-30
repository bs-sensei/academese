// Electron main process: a thin shell.
//   - starts two Bare workers with pear-runtime:
//       /workers/shelf.mjs  the shelf itself (P2P data, storage)
//       /workers/main.js    Pear's over-the-air updater (from hello-pear-worker)
//   - serves the page on a private shelf:// scheme and forwards its /api/*
//     requests to the shelf worker, so the same page runs in a browser
//     (via web.js) and here
//   - opens and saves files with the operating system
const { app, BrowserWindow, ipcMain, protocol, shell, dialog, clipboard, nativeTheme, Menu } = require('electron')
const fs = require('fs')
const { spawn, execFileSync } = require('child_process')
const { openWithSystem } = require('./open-file.js')
const fsp = require('fs/promises')
const os = require('os')
const path = require('path')
const PearRuntime = require('pear-runtime')
const FramedStream = require('framed-stream')
const { createRpcClient } = require('./rpc-client.js')
// Copied from ../lib by scripts/sync-shared.js. Key lookup needs the network,
// so main does it (as the web server does), not the Bare worker.
const keylookup = require('../lib/keylookup.cjs')
const zenodo = require('../lib/zenodo.cjs')
const pkg = require('../package.json')

const SCHEME = 'shelf'
const ORIGIN = `${SCHEME}://app`
const ROOT = path.join(__dirname, '..')
const RENDERER = path.join(ROOT, 'renderer')

// Keep in step with PAGE_CSP in lib/api.js.
const PAGE_CSP = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'; worker-src 'self' blob:; img-src 'self' blob: data:; font-src 'self' data:; object-src 'none'; frame-ancestors 'none'"
const MIME = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8', json: 'application/json', wasm: 'application/wasm', png: 'image/png', svg: 'image/svg+xml',
  pfb: 'application/octet-stream', bcmap: 'application/octet-stream', icc: 'application/octet-stream', ttf: 'font/ttf', woff: 'font/woff', woff2: 'font/woff2'
}

// ---- command line -------------------------------------------------------------
// --storage <dir>   keep all data there (run two copies with different dirs to test two peers)
// --no-updates      disable over-the-air updates (npm start passes this)
// --updates         force them on in development
const argv = process.argv
const option = (name) => { const i = argv.indexOf('--' + name); return i !== -1 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : null }
const flag = (name) => argv.includes('--' + name)

function storageDir () {
  const custom = option('storage')
  if (custom) return path.resolve(custom)
  // Development data goes in a separate, persistent folder so it never mixes
  // with an installed copy, and never disappears with a temp directory.
  const named = (name) => app.isPackaged ? path.join(app.getPath('appData'), name) : path.join(app.getPath('appData'), `${name} (dev)`)
  // The app was called Manual Shelf, then Journal Shelf; keep using an older
  // folder if that's where the data is.
  const current = named(pkg.productName)
  if (fs.existsSync(current)) return current
  for (const old of ['Journal Shelf', 'Manual Shelf']) {
    const before = named(old)
    if (before !== current && fs.existsSync(before)) return before
  }
  return current
}

const DIR = storageDir()
// Electron's own data (cache, local storage) goes inside it too, so two
// copies with different --storage dirs are fully separate.
app.setPath('userData', path.join(DIR, 'electron'))

function shouldUpdate () {
  if (flag('no-updates')) return false
  if (flag('updates')) return true
  if (!app.isPackaged) return false
  if (process.platform === 'win32') return !!process.windowsStore
  if (process.platform === 'darwin') return !process.mas
  // Linux: Pear replaces an AppImage in place; a .deb is updated by the package manager.
  return !!process.env.APPIMAGE
}

function appPath () {
  if (!app.isPackaged) return null
  if (process.platform === 'linux') return process.env.APPIMAGE || null
  if (process.platform === 'win32') return process.execPath
  return path.join(process.resourcesPath, '..', '..') // the .app bundle on macOS
}

protocol.registerSchemesAsPrivileged([{
  scheme: SCHEME,
  privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, codeCache: true }
}])

// ---- workers ------------------------------------------------------------------
let win = null
let rpc = null
let shelfWorker = null
let updaterPipe = null

function startWorker (specifier, args, label) {
  const file = path.join(ROOT, specifier)
  const stream = PearRuntime.run(file, args.map(String))
  const tag = `[${label}] `
  if (stream.stdout) stream.stdout.on('data', (d) => process.stdout.write(tag + d))
  if (stream.stderr) stream.stderr.on('data', (d) => process.stderr.write(tag + d))
  return { stream, pipe: new FramedStream(stream) }
}

function startShelf () {
  shelfWorker = startWorker('/workers/shelf.mjs', [path.join(DIR, 'shelf')], 'shelf')
  rpc = createRpcClient(shelfWorker.pipe)
  rpc.onEvent((name, shelf) => send('shelf:event', name, shelf))
  const onExit = () => send('shelf:event', 'worker-exit')
  shelfWorker.stream.on('close', onExit)
  shelfWorker.stream.on('exit', onExit)
}

// The updater is optional in development: it needs `npm run inline-worker`
// (which writes workers/main.js) and a real `upgrade` link from `pear touch`.
function startUpdater () {
  const file = path.join(ROOT, 'workers', 'main.js')
  if (!fs.existsSync(file)) { console.log('[updater] workers/main.js missing; run `npm run inline-worker` to enable updates'); return }
  if (!pkg.upgrade || pkg.upgrade.includes('YOUR_KEY_HERE')) { console.log('[updater] no upgrade link in package.json; run `pear touch` and set "upgrade"'); return }
  const ext = process.platform === 'linux' ? '.AppImage' : process.platform === 'darwin' ? '.app' : '.msix'
  const w = startWorker('/workers/main.js', [shouldUpdate(), pkg.version, pkg.upgrade, pkg.productName + ext, DIR, appPath() || ''], 'updater')
  updaterPipe = w.pipe
  // The updater speaks plain strings: 'updating', 'updated', 'pear:updateApplied', ...
  updaterPipe.on('data', (data) => send('pear:event', data.toString()))
}

function send (channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
}

// ---- the shelf:// scheme ------------------------------------------------------
async function handleRequest (request) {
  const url = new URL(request.url)
  if (url.host !== 'app') return new Response('Not found', { status: 404 })

  if (url.pathname === '/api/pgp/lookup' && request.method === 'POST') {
    try {
      const q = JSON.parse(await request.text() || '{}')
      return Response.json(await keylookup.lookupKey(q))
    } catch (err) {
      return Response.json({ error: err.message }, { status: err.status || 502 })
    }
  }

  // Depositing on Zenodo for a DOI: the token passes through and is not kept.
  if (url.pathname === '/api/zenodo/deposit' && request.method === 'POST') {
    try {
      return Response.json(await zenodo.handleDeposit(Buffer.from(await request.arrayBuffer())))
    } catch (err) {
      return Response.json({ error: err.message, draft: err.draft || null }, { status: err.status || 502 })
    }
  }

  if (url.pathname.startsWith('/api/')) {
    if (!rpc) return Response.json({ error: 'The journal is starting.' }, { status: 503 })
    const headers = {}
    request.headers.forEach((v, k) => { headers[k] = v })
    const body = request.method === 'GET' || request.method === 'HEAD' ? null : Buffer.from(await request.arrayBuffer())
    try {
      const res = await rpc.request({ method: request.method, path: url.pathname, query: url.search.slice(1), headers }, body)
      const payload = res.json !== undefined ? JSON.stringify(res.json) : res.body
      return new Response(payload, { status: res.status, headers: res.headers })
    } catch (err) {
      return Response.json({ error: err.message }, { status: 502 })
    }
  }

  // Static files from renderer/: the page and pdf.js.
  const rel = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1))
  if (!/^[A-Za-z0-9._\-/]+$/.test(rel) || rel.split('/').some((p) => p === '..' || p === '')) return new Response('Not found', { status: 404 })
  try {
    const data = await fsp.readFile(path.join(RENDERER, rel))
    const ext = rel.split('.').pop()
    const headers = { 'content-type': MIME[ext] || 'application/octet-stream', 'x-content-type-options': 'nosniff' }
    if (rel === 'index.html') Object.assign(headers, { 'content-security-policy': PAGE_CSP, 'cache-control': 'no-store' })
    return new Response(data, { status: 200, headers })
  } catch {
    return new Response('Not found', { status: 404 })
  }
}

// Fetch a manual's bytes from the worker (for Open / Download).
async function fetchFile (shelfId, manualPath) {
  if (!/^[0-9a-f]{16}$/.test(String(shelfId))) throw new Error('Unknown journal.')
  const res = await rpc.request({ method: 'GET', path: `/api/s/${shelfId}/file`, query: 'path=' + encodeURIComponent(manualPath), headers: {} })
  if (res.status !== 200) throw new Error((res.json && res.json.error) || 'Could not read that file.')
  return res.body
}
const safeName = (p) => (String(p).split('/').pop() || 'manual').replace(/[^A-Za-z0-9._ -]/g, '-')

// ---- window -------------------------------------------------------------------
function createWindow () {
  win = new BrowserWindow({
    width: 1320,
    height: 900,
    minWidth: 380,
    minHeight: 500,
    title: pkg.productName,
    // The taskbar / window icon. A packaged app also has it built into the
    // program; this covers npm start, where Electron's own icon would show.
    icon: windowIcon(),
    // Matches the page's background, so the window doesn't flash before it draws.
    backgroundColor: chrome().color,
    // Windows and macOS: no system title bar; the page's masthead is the title
    // bar. macOS keeps its traffic lights; Windows gets its window buttons over
    // the top right, in the page's colours. Linux: the system's frame.
    ...(CUSTOM_TITLE_BAR
      ? { titleBarStyle: 'hidden', ...(IS_MAC ? { trafficLightPosition: { x: 16, y: 13 } } : { titleBarOverlay: { ...chrome(), height: CHROME_HEIGHT } }) }
      : {}),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  if (!IS_MAC) { win.setMenuBarVisibility(false); win.setAutoHideMenuBar(false) } // no menu bar; its shortcuts still work
  // No pop-up windows; plain web links open in the user's browser.
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//.test(url)) shell.openExternal(url)
    return { action: 'deny' }
  })
  win.webContents.on('will-navigate', (e, url) => { if (!url.startsWith(ORIGIN + '/')) e.preventDefault() })
  win.loadURL(process.env.PEAR_DEV_SERVER_URL || ORIGIN + '/')
}

// Windows installer (Squirrel) runs the app with --squirrel-* while installing,
// updating and uninstalling: add or remove the Start menu shortcut, then quit.
function handleSquirrelEvent () {
  if (process.platform !== 'win32') return false
  const cmd = process.argv[1]
  if (!cmd || !cmd.startsWith('--squirrel-')) return false
  const update = path.resolve(path.dirname(process.execPath), '..', 'Update.exe')
  const exe = path.basename(process.execPath)
  const run = (args) => { try { spawn(update, args, { detached: true, stdio: 'ignore' }).unref() } catch {} }
  if (cmd === '--squirrel-install' || cmd === '--squirrel-updated') run(['--createShortcut', exe])
  if (cmd === '--squirrel-uninstall') run(['--removeShortcut', exe])
  setTimeout(() => app.quit(), 1000)
  return true
}
const squirrelEvent = handleSquirrelEvent()

// desktop/build/icon.ico on Windows, icon.png elsewhere (512×512), if present.
function windowIcon () {
  const file = path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png')
  return fs.existsSync(file) ? file : undefined
}

// ---- window chrome: follows the page's theme (Auto, Light, Dark) ----
const IS_MAC = process.platform === 'darwin'
// Windows and macOS: the page's masthead is the title bar. Linux keeps the
// system's own frame: window managers there (and WSLg, which shows Linux apps
// on Windows) don't all place a self-drawn frame correctly when maximizing.
// Keep this rule in step with titleBar in preload.js.
const CUSTOM_TITLE_BAR = process.platform === 'win32' || IS_MAC
const CHROME_HEIGHT = 36 // keep in step with --chrome in ui/index.html
const chrome = () => nativeTheme.shouldUseDarkColors
  ? { color: '#15181C', symbolColor: '#E6E8EB' }
  : { color: '#FFFFFF', symbolColor: '#1B1F24' }
nativeTheme.on('updated', () => {
  if (!win || win.isDestroyed()) return
  win.setBackgroundColor(chrome().color)
  if (CUSTOM_TITLE_BAR && !IS_MAC && typeof win.setTitleBarOverlay === 'function') win.setTitleBarOverlay({ ...chrome(), height: CHROME_HEIGHT })
})

// A menu for its keyboard shortcuts (copy, paste, zoom…), shown only on macOS,
// where apps keep their menu at the top of the screen.
function setMenu () {
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    ...(IS_MAC ? [{ role: 'appMenu' }] : []),
    { role: 'editMenu' },
    {
      label: 'View',
      submenu: [
        { role: 'resetZoom' }, { role: 'zoomIn' }, { role: 'zoomOut' },
        { type: 'separator' }, { role: 'togglefullscreen' },
        ...(app.isPackaged ? [] : [{ type: 'separator' }, { role: 'reload' }, { role: 'toggleDevTools' }])
      ]
    },
    { role: 'windowMenu' }
  ]))
}

app.whenReady().then(() => {
  if (squirrelEvent) return
  setMenu()
  // macOS shows the Dock icon from the app bundle; under npm start, use ours.
  if (IS_MAC && !app.isPackaged && app.dock) {
    const png = path.join(__dirname, '..', 'build', 'icon.png')
    if (fs.existsSync(png)) app.dock.setIcon(png)
  }
  // The page's theme switch: 'auto' follows the system.
  ipcMain.handle('app:theme', (e, mode) => {
    nativeTheme.themeSource = mode === 'dark' || mode === 'light' ? mode : 'system'
  })
  fsp.rm(path.join(os.tmpdir(), 'academese'), { recursive: true, force: true }).catch(() => {})
  protocol.handle(SCHEME, handleRequest)

  ipcMain.on('pkg', (e) => { e.returnValue = pkg })

  // "Open in your PDF app": hand a temporary copy to the system. This always
  // settles (see open-file.js), so the window always gets an answer.
  ipcMain.handle('shelf:openFile', async (e, shelfId, manualPath) => {
    const data = await fetchFile(shelfId, manualPath)
    // A fresh name each time: an app may still hold the previous copy open (Windows locks it).
    const dir = path.join(os.tmpdir(), 'academese', String(Date.now()))
    await fsp.mkdir(dir, { recursive: true })
    const file = path.join(dir, safeName(manualPath))
    await fsp.writeFile(file, data)
    await openWithSystem(file, {
      shell, spawn, execFileSync,
      platform: process.platform,
      env: process.env,
      readFile: (f) => fs.readFileSync(f, 'utf8')
    })
  })

  ipcMain.handle('shelf:saveFile', async (e, shelfId, manualPath) => {
    const { canceled, filePath } = await dialog.showSaveDialog(win, {
      defaultPath: path.join(app.getPath('downloads'), safeName(manualPath))
    })
    if (canceled || !filePath) return { saved: false }
    await fsp.writeFile(filePath, await fetchFile(shelfId, manualPath))
    return { saved: true, filePath }
  })

  ipcMain.handle('shelf:copy', (e, text) => { clipboard.writeText(text) })

  ipcMain.handle('pear:applyUpdate', () => new Promise((resolve, reject) => {
    if (!updaterPipe) return reject(new Error('Updates are not enabled.'))
    const onData = (data) => {
      const msg = data.toString()
      if (msg === 'pear:updateApplied') { updaterPipe.off('data', onData); resolve() }
      if (msg.startsWith('pear:updateFailed')) { updaterPipe.off('data', onData); reject(new Error(msg.slice(18))) }
    }
    updaterPipe.on('data', onData)
    updaterPipe.write('pear:applyUpdate')
  }))

  ipcMain.handle('app:afterUpdate', () => { app.relaunch(); app.quit() })

  startShelf()
  startUpdater()
  createWindow()
})

// Close the shelf cleanly before quitting, so every write reaches disk.
let quitting = false
app.on('before-quit', (e) => {
  if (quitting || !rpc) return
  e.preventDefault()
  quitting = true
  rpc.shutdown(8000).finally(() => {
    try { shelfWorker.stream.destroy() } catch {}
    app.quit()
  })
})

app.on('window-all-closed', () => app.quit())
