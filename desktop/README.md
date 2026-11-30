# Academese (desktop)

The Pear desktop app. It uses the same page, the same gate and the same shelf logic as the web version in the folder above, laid out like Holepunch's `hello-pear-electron` template.

```
 window (renderer)          Electron main                  Bare workers
 ui/index.html   ──fetch──▶ shelf://app/api/*  ──frames──▶ workers/shelf.mjs
 window.bridge   ◀─events── forwards bytes,    ◀─────────  ReviewApp: Corestore, Autobase,
                            opens/saves files              Hyperdrive, Hyperswarm
                                                ──strings─▶ workers/main.js (Pear OTA updater)
```

- **`electron/main.js`** is a thin shell. It starts both workers with `pear-runtime` and serves the page on a private `shelf://` scheme. It forwards `/api/*` requests to the shelf worker, and hands files to the operating system for Open and "Save a copy".
- **`workers/shelf.mjs`** owns all peer-to-peer data. Its logic lives in `../lib/shelf-worker.js` and `../lib/api.js`, the same code the web server uses.
- **`electron/preload.js`** exposes `window.bridge`. The page has no Node or Bare access.
- **Signature checking** runs in the page with OpenPGP.js. It's copied in from `../ui/vendor/openpgp` or this app's `node_modules`. Key lookups (keyservers, WKD) run in the main process, like the web server does them.
- **`lib/` and `renderer/`** are copies of `../lib` and `../ui`, made by `scripts/sync-shared.js` before every start or build. Edit the originals.

## Run it

```sh
cd desktop
npm install            # or: npm run install:all (as in the Pear template)
npm start              # copies shared code, then starts with updates off
```

On first launch you choose **Start a new shelf** (you become its editor) or **Join a shelf** (paste the editor's shelf key). Add more later from the shelf menu at the left of the issue line (**Add a shelf**), and switch between them there. The editor finds a shelf's key under **Editorial office → Invite readers**, or on the **All shelves** page. A friend who joins sees a "looking for the shelf" notice until they connect to a peer. That notice also shows their key, which they send to the owner to get comment access.

### Two peers on one machine

Each copy needs its own storage folder:

```sh
npm start                                   # the owner, default storage
npm start -- --storage ~/manual-shelf-friend   # a friend
```

### Where data lives

| | Folder |
|---|---|
| Development (`npm start`) | your OS's app-data folder, under `Manual Shelf (dev)` |
| Installed app | your OS's app-data folder, under the app's name |
| `--storage <dir>` | exactly that folder |

Inside it: `shelf/` holds your shelves (`shelf.json` lists them; each keeps its data in `shelves/<id>/`, or in `corestore/` if it was set up by a single-shelf version), `electron/` holds Electron's own cache, and `pear-runtime/` holds the updater's data. Delete `shelf/` to see the first-run screen again, or take one shelf off the list from **All shelves** (its folder stays, so joining it again brings it back).

Quitting asks the worker to close the shelf before the app exits, so every write reaches disk.

The app is now called **Journal Shelf**. If you used it while it was called Manual Shelf, it keeps using the old `Manual Shelf (dev)` (or `Manual Shelf`) folder, so your shelves are still there.

Your logo and favicon go in `../ui/academese.jpg` and `../ui/favicon.jpg`; `npm start` copies `ui/` (images included) into the app.

## Over-the-air updates

Updates come from a Pear drive your app follows. To enable them:

1. Run `pear touch` and put the `pear://` link it prints in `"upgrade"` in `package.json`.
2. Run `npm run inline-worker`. This writes `workers/main.js`, Pear's updater worker, from the `hello-pear-worker` package, the same way the template does.
3. Test with `npm run start:updates`. When an update arrives, the app shows **Restart to update**.

Without both steps the app runs normally and logs that updates are off.

Releasing (stage, provision, multisig) follows the Pear docs: https://docs.pears.com/pear/how-to/operate-an-app.md. `pear.json` holds the multisig settings. Fill in your signers' public keys before production.

## Building installers

On each platform you want to ship, in `desktop/`:

```sh
npm install                # also fetches the Forge makers
npm run package            # out/Journal Shelf-<platform>-<arch>/ : an unpacked app, to check it runs
npm run make               # out/make/ : installers for this platform
```

| Built on | You get |
|---|---|
| Windows | `out/make/squirrel.windows/x64/JournalShelfSetup.exe`, plus a .zip |
| macOS | `out/make/Journal Shelf-<version>-<arch>.dmg`, plus a .zip |
| Linux | `out/make/deb/x64/journal-shelf_<version>_amd64.deb`, plus a .zip |

Each installer has to be built on its own platform (or a CI runner for it, e.g. GitHub Actions with windows-latest, macos-latest and ubuntu-latest). Both `package` and `make` copy the shared `lib/` and `ui/` (with your logo) into the app first.

- **Icons:** put `build/icon.icns` (macOS), `build/icon.ico` (Windows) and `build/icon.png` (512×512, Linux) here; they're picked up if present.
- **Signing:** unsigned builds work, but macOS Gatekeeper blocks them until the user right-clicks → Open, and Windows SmartScreen warns. To sign, see the comments in `forge.config.js` and https://www.electronforge.io/guides/code-signing.
- **Updates:** Pear's over-the-air updates apply to the formats in the Pear template (DMG, MSIX, AppImage). The Windows Setup.exe and the .deb here turn Pear updates off; people install new versions by downloading the next installer. For Pear updates on Windows and Linux, use the makers and `build/` from https://github.com/holepunchto/hello-pear-electron (MSIX, AppImage, Flatpak) with the settings here that differ (`asar: false`, the ignore list).
- Version numbers come from `"version"` in `package.json`; raise it for each release.

## What has and hasn't been tested

Tested:
- The request path from main process to worker: framing, binary uploads and downloads, setup, the startup race, and restart persistence (`../test/desktop.test.js`).
- The page's desktop features, against a stand-in for the main process.
- Everything shared with the web version.

Not run yet, because it needs Electron, Bare and pear-runtime installed: `electron/main.js`, `workers/shelf.mjs`, and the updater. If something fails on first start, it will most likely be one of those three files. Check the terminal for `[shelf]` and `[updater]` lines.
