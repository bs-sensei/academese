// Hand a file to the operating system's default app, without ever hanging.
//
// shell.openPath() can wait forever when the desktop has no working opener,
// which is common under WSL (xdg-open has no display server or default app
// to talk to). A handler that never settles leaves the window with
// "reply was never sent", so this always settles within `timeout`.
//
// Under WSL the file goes to Windows instead: `wslview` (from wslu) if it's
// installed, otherwise `explorer.exe` with the Windows form of the path.
// Dependencies are passed in so this can be tested without Electron.

function isWsl ({ platform, env, readFile }) {
  if (platform !== 'linux') return false
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true
  try { return /microsoft|wsl/i.test(readFile('/proc/version')) } catch { return false }
}

function launch (spawn, cmd, args) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(cmd, args, { detached: true, stdio: 'ignore' })
    } catch (err) {
      return reject(err)
    }
    child.once('error', reject)
    // We only wait for the program to start. explorer.exe, for one, exits
    // with a non-zero code even when it worked.
    child.once('spawn', () => { child.unref(); resolve() })
  })
}

function withTimeout (promise, ms, message) {
  let timer
  return Promise.race([
    promise,
    new Promise((resolve, reject) => { timer = setTimeout(() => reject(new Error(message)), ms) })
  ]).finally(() => clearTimeout(timer))
}

const GAVE_UP = 'Your system didn’t open the file. Use View PDF to read it here, or save a copy.'

/**
 * @param {string} file  absolute path
 * @param {object} deps  { shell, spawn, execFileSync, platform, env, readFile, timeout }
 */
async function openWithSystem (file, deps) {
  const timeout = deps.timeout || 6000
  if (isWsl(deps)) {
    try {
      return await withTimeout(launch(deps.spawn, 'wslview', [file]), timeout, GAVE_UP)
    } catch {}
    const winPath = String(deps.execFileSync('wslpath', ['-w', file])).trim()
    return withTimeout(launch(deps.spawn, 'explorer.exe', [winPath]), timeout, GAVE_UP)
  }
  const err = await withTimeout(deps.shell.openPath(file), timeout, GAVE_UP)
  if (err) throw new Error(err)
}

module.exports = { openWithSystem, isWsl, withTimeout, GAVE_UP }
