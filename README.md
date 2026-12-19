# LingoLens

LingoLens is a Windows desktop browser that translates web pages in place and
overlays translations over words inside images. It is a standalone app: no
browser extension, account, or sign-in is needed.

![LingoLens start screen](docs/screenshot.png)

## Download and install

The installer is not stored in this source repository because it is a large
build artifact. Download it from the [latest GitHub Release](https://github.com/bengw1010/test/releases/latest), or use the direct
[LingoLens-Setup-1.0.0.exe download](https://github.com/bengw1010/test/releases/download/v1.0.0/LingoLens-Setup-1.0.0.exe).

1. Double-click the downloaded installer.
2. Follow the installer. It installs per user, so no administrator password is
   needed, and adds **LingoLens** shortcuts to the Desktop and Start Menu.
3. Launch LingoLens from the shortcut that the installer opens.

No Node.js, browser extension, or other downloads are needed for the installed
app.

LingoLens is currently unsigned, so Windows SmartScreen may show "Windows
protected your PC" the first time. Click **More info** then **Run anyway**.

The local `dist` folder (where the installer is written when building from
source) is intentionally ignored by Git. See [Build from source](#build-from-source)
below to create it yourself.

## Use it

1. Paste a web address in the address bar and press Enter.
2. Pick the language you want in **Translate into**. Page text is translated
   automatically while **Live** is on.
3. Keep **Images** on to translate text that is part of images, such as manga
   speech bubbles and signs. **Image language** defaults to **Auto-detect**;
   choose a specific language if a sign is misread or the text is vertical.
4. Click **Original** at any time to remove the translations and see the page
   as it was.

The toolbar also has:

- **Tabs** and browser history navigation.
- **Page text** and **Images** switches, so you can translate either one
  independently.
- **Overlay** styles: **Blend** samples the style around the text, while
  **Dark** and **Light** use fixed colours.
- **Translate page** for a fresh pass, and **Live** to control automatic
  translation as pages load or change.

Keyboard shortcuts include `Ctrl+L` (address bar), `Ctrl+T` (new tab),
`Ctrl+W` (close tab), `Ctrl+R`/`F5` (reload), and `Alt+Left`/`Alt+Right`
(back/forward).

Pages and recognized image text are sent to third-party translation services
to produce translations. OCR runs locally on your computer. LingoLens has no
account system, analytics, or telemetry.

## Build from source

Requirements: Windows 10/11 x64, Node.js, pnpm, and Inno Setup 6 for the
installer.

```powershell
pnpm install
pnpm start
pnpm test
pnpm run package          # creates dist\LingoLens-win32-x64
pnpm run build:installer  # creates dist\LingoLens-Setup-1.0.0.exe
```

`pnpm test` runs the language, translation-fallback, desktop UI, multilingual,
canvas, and manga OCR checks. Some tests use mocked translation; live image
translation tests need an internet connection.

The Windows installer is built from `scripts\installer.iss` with Inno Setup 6.
`scripts\install-shortcuts.ps1` can create Desktop and Start Menu shortcuts for
an unpackaged build instead.

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for bundled third-party
libraries, OCR models, and translation services.
