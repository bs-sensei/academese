// Electron Forge config.
//
//   npm run package   an unpacked app in out/  (quick check that it runs)
//   npm run make      installers for the platform you run it on, in out/make/
//
// Each installer is built on its own platform: Windows (Setup.exe) on Windows,
// macOS (DMG) on a Mac, Linux (.deb) on Linux. A .zip of the app is made on all three.
// Icons: put build/icon.icns (macOS), build/icon.ico (Windows) and
// build/icon.png (Linux, 512×512) next to this file; they're used if present.
const fs = require('fs')
const path = require('path')

const icon = (ext) => fs.existsSync(path.join(__dirname, 'build', 'icon.' + ext)) ? path.join(__dirname, 'build', 'icon.' + ext) : undefined

module.exports = {
  packagerConfig: {
    name: 'Academese',
    executableName: 'academese',
    // packager adds the right extension (.icns / .ico) itself.
    icon: icon('icns') || icon('ico') ? path.join(__dirname, 'build', 'icon') : undefined,
    // Bare workers are started from files on disk, so keep the app unpacked
    // rather than in an asar archive.
    asar: false,
    ignore: [/^\/scripts($|\/)/, /^\/out($|\/)/, /^\/build($|\/)/, /\.md$/]
    // macOS signing and notarization (needed so Gatekeeper opens it without a
    // warning): add osxSign: {} and osxNotarize: { appleId, appleIdPassword, teamId }
    // from environment variables. See https://www.electronforge.io/guides/code-signing
  },
  makers: [
    { name: '@electron-forge/maker-zip', platforms: ['darwin', 'linux', 'win32'] },
    {
      name: '@electron-forge/maker-squirrel', // Windows: JournalShelfSetup.exe
      platforms: ['win32'],
      config: {
        name: 'academese',
        authors: 'Academese',
        setupExe: 'AcademeseSetup.exe',
        setupIcon: icon('ico')
        // Signing: certificateFile and certificatePassword (from environment variables).
      }
    },
    {
      name: '@electron-forge/maker-dmg', // macOS: Journal Shelf.dmg
      platforms: ['darwin'],
      config: { name: 'Academese', icon: icon('icns') }
    },
    {
      name: '@electron-forge/maker-deb', // Debian/Ubuntu: journal-shelf_<version>_<arch>.deb
      platforms: ['linux'],
      config: {
        options: {
          name: 'academese',
          productName: 'Academese',
          bin: 'academese',
          maintainer: 'Academese',
          homepage: 'https://example.org',
          icon: icon('png'),
          categories: ['Office', 'Education']
        }
      }
    }
  ]
}
