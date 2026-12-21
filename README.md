<div align="center">

  <img src="assets/brand/app_logo_wordmark.png" alt="Nuvio" width="300" />

  <p>
    A free, open-source media app for your phone, your desktop, and the TV you already own.
    <br />
    Bring your own sources. Nuvio turns them into a library with artwork, ratings, subtitles, and your place saved on every screen.
  </p>

[Website](https://nuvio.tv) · [GitHub releases](https://github.com/NuvioMedia/NuvioTVSmart/releases/latest) · [Support Nuvio](https://nuvio.tv/support)

</div>

> [!NOTE]
> This is a fork of [NuvioMedia/NuvioTVSmart](https://github.com/NuvioMedia/NuvioTVSmart) that adds experimental support for Hisense VIDAA TVs. Everything else is the same as upstream. The VIDAA part is not supported by the Nuvio team, so please report VIDAA problems here, not upstream. Jump to [VIDAA](#hisense-vidaa-experimental).

## Get Nuvio TV

Nuvio TV supports **Samsung Tizen TVs from 2017 onward (Tizen 3+)**, **LG webOS TVs from 2016 onward (webOS 3+)**, **Vega OS 2.0**, and **Hisense VIDAA OS (Experimental Port)**.
The startup compatibility baseline is Samsung Tizen 3.0 / Chromium 47, LG webOS 3.0 / Chromium 38, and Hisense VIDAA OS (Chromium / WebKit runtime).

The package ships two application bundles built from the same source: the current bundle for Chromium 56 and newer, and an ES5 bundle for older engines. The boot guard selects the correct one before the app starts, so the package, app id, data and UI are the same on every supported TV. Only the JavaScript engine target changes.

Platform capabilities are intentionally version-dependent:

- **Hisense VIDAA OS (Experimental Port)** — TV remote navigation, a fixed TV canvas, and playback through the TV runtime's HTML video backend, with native HLS preferred when supported. Audio and subtitle availability depends on the TV firmware.
- **Amazon Fire TV Stick with Vega OS 2.0** — Fire TV Stick 4K Select (2025), Fire TV Stick HD (2nd Gen, 2026) and Fire TV Stick 4K (3rd Gen, 2026). Check **Settings → My Fire TV → About** and [Amazon's device list](https://developer.amazon.com/docs/vega/2.0/vega-release-notes). For Fire OS devices, including earlier Android-based Sticks, use [Nuvio for Android TV](https://github.com/NuvioMedia/NuvioTV).
- **LG webOS 3.x** — the app, direct playback and external subtitles are supported. The companion service (embedded track metadata and torrent/P2P) and plugins are unavailable because the runtime has neither Node 8 nor WebAssembly; trailers are unavailable because Chromium 38 cannot run the trailer embed.
- **LG webOS 4.x** — the app, direct playback and external subtitles are supported. The companion service (embedded track metadata and torrent/P2P) is unavailable because webOS 4 runs Node 0.12; plugin execution requires webOS 5.
- **Samsung Tizen 3.x** — the app and direct playback are supported, but torrent/P2P and plugins are unavailable by design.
- **Samsung Tizen 4.x** — the app and direct playback are supported, but torrent/P2P playback is unavailable by design. Some advanced audio and subtitle features may also be limited.
- **Samsung Tizen 5.x** — torrent/P2P playback is supported through the bundled local EngineFS service. The packaged PluginService, plugin execution and remote plugin synchronization also run on Tizen 5.x, including the Node 4.4.3 service runtime of Tizen 5.5.
- **Samsung Tizen 6+** — torrent/P2P and the packaged PluginService are supported. Plugin execution requires the packaged service plus the TV runtime's Worker and WebAssembly support. Tizen 6 and later use the same current Tizen service pipeline.
- **LG webOS 5.x** — torrent/P2P and the packaged plugin service are supported, with the limited plugin resource quotas used by the older webOS runtime.
- **LG webOS 6+** — torrent/P2P and the packaged plugin service are supported with the modern plugin resource quotas.

On Tizen 5+ and LG webOS, torrent/P2P uses only the bundled local companion service; no external torrent streaming server is configured or required.

- [Hisense VIDAA (experimental)](#hisense-vidaa-experimental): run or host the web build, see below
- [Nuvio TV Installer](https://github.com/NuvioMedia/NuvioTVSmart/releases/latest) for Windows, macOS, and Linux
- [Nuvio TV Installer for iPhone and iPad](https://github.com/NuvioMedia/NuvioTVSmart/releases/latest) as an unsigned IPA, also available as an [AltStore/SideStore source](https://github.com/NuvioMedia/NuvioTVSmart/releases/latest/download/NuvioTVSmart-Installer-AltStore.json)
- [Nuvio TV Installer for Android](https://github.com/NuvioMedia/NuvioTVSmart/releases/latest) as an APK for phones and tablets

Each release carries the latest [Nuvio TV Installer](https://github.com/NuvioMedia/NuvioTVSmart-Installer/releases/latest), which has its own versions and updates itself.

- [Samsung Tizen WGT](https://github.com/NuvioMedia/NuvioTVSmart/releases/latest) for manual installation
- [LG webOS Homebrew repository](https://raw.githubusercontent.com/NuvioMedia/NuvioTVWebOS/main/webosbrew/apps.json)
- [LG webOS IPK](https://github.com/NuvioMedia/NuvioTVSmart/releases/latest) for manual installation

## Hisense VIDAA (experimental)

VIDAA is the TV OS on Hisense TVs (and some Toshiba, Sharp and other brands). There's no Nuvio app for it, so this fork makes the regular web build usable in the TV's own browser: the remote's arrows, OK and Back work, and the layout is fixed at 1920×1080 so it isn't zoomed in or cut off. Navigation is remote-only (no mouse pointer).

Things to know before you try it:

- It's a web page in the TV browser, not an installed app. Something has to serve it (your computer, or a host you set up).
- The VIDAA code now builds on [@Empi9245](https://github.com/Empi9245)'s version of this port, which was tested on a real TV (firmware U09.60). Other versions may behave differently.
- Playback uses the browser's video player, so which files play (MKV, AC-3, DTS, HEVC…) depends on your TV.
- Most of this port was written with AI help.

Upstream decided not to support VIDAA ([#790](https://github.com/NuvioMedia/NuvioTVSmart/issues/790), [#1007](https://github.com/NuvioMedia/NuvioTVSmart/pull/1007)). They'd only consider an official native app through VIDAA's partner programme, which isn't realistic for a hobby fork.

### Running it from your computer

Your computer and the TV need to be on the same network.

```bash
git clone https://github.com/derpwinnie/NuvioTVSmart.git
cd NuvioTVSmart
npm install
npm run build
npm run serve:vidaa
```

The terminal prints an address like `http://192.168.1.50:4173/?wrapper=vidaa`. Open it in the TV's browser and bookmark it. The app usually detects VIDAA on its own; the `?wrapper=vidaa` part is there in case it doesn't.

The page only works while your computer is running the server. The server doesn't hand out git data, dotfiles, `node_modules` or the `local*.properties` files, but anyone on your network can open the app while it's running.

### Hosting it somewhere

**No hosting needed:** this fork's VIDAA build is published for free on GitHub Pages at <https://derpwinnie.github.io/NuvioTVSmart/vidaa.html> and updated on every push. Open that on the TV or point a tile at it.

To host your own copy instead, `npm run package:vidaa` puts a static build in `dist/vidaa/` (plus `dist/nuvio-vidaa.zip`). Upload that to any static host (there's a `vercel.json` for Vercel) and open `https://<your-host>/vidaa.html` on the TV. `vidaa.html` always starts in VIDAA mode, and each build gets new file names so the TV doesn't keep old code. The zip is not something you can install on the TV.

### Home screen tile

**This fork's tile tool (recommended).** Download the program for your computer from the [releases](../../releases) and double-click it; no Node.js or git needed. The dashboard opens in your browser: **Set up with one click**, find your TV, type the PIN shown on the TV, install. By default the tile opens the free hosted build above, so you don't need to host anything; you can point it at your own copy instead. Works on Windows, macOS and Linux. From source: `npm run vidaa:tile`. Details in [docs/vidaa-tile.md](./docs/vidaa-tile.md).

It uses the same TV mechanism as [Sidee](https://github.com/Empi9245/Sidee) by @Empi9245 (the protocol reference, credited there and in the source), and adds Linux support, your own tile address, tile listing and removal, a pinned TV connection, and a dashboard that stays on `127.0.0.1` by default. It still ships **no** Hisense key material: the one-click setup downloads the certificate from a pinned, checksum-verified Sidee commit onto your computer, or you can extract it from your own copy of the VIDAA app instead.

**Old DNS trick (legacy).** [`installer/legacy/`](./installer/legacy) still has the old script that redirects the TV's DNS to your computer and asks the TV browser to install a tile. It needs root and often fails on newer firmware. Prefer the tile tool above.

Don't mess with launcher files or the `1969` service menu; people have bricked TVs that way.

### Problems

Open an issue with your TV model, VIDAA version and what happened. For remote problems, say which key. If an update doesn't show up, clear the browser data for the page on the TV.

### Ideas (not planned)

These are ideas I wrote down so I don't forget them, not plans. Any of them could turn out wrong or not worth it.

- **Sending small fixes upstream.** Upstream won't take VIDAA, but it does take bug fixes. Some things we ran into might also happen on Tizen, webOS or in the browser, like the player's Sources panel not getting real focus or the dev server serving repo files to the network. Could still fail if the bugs turn out to be VIDAA-only, and each fix needs its own issue and before/after proof.
- **A proper native VIDAA app.** It's the only route upstream said it would accept. It needs VIDAA's partner programme, an NDA and a lot of time, so it's probably out of reach.
- **A permanent public URL.** Then people could just bookmark it with no PC or DNS tricks. Someone has to pay for it and be responsible for it, and if it goes down every TV using it breaks.
- **Backend settings.** The fork's builds point at Nuvio's own backend by default (`scripts/envProperties.mjs`); upstream leaves that empty on purpose. It could move into deploy settings, but then login breaks for anyone who doesn't set it, and `npm run test:vidaa` expects it to be there.
- **A list of tested TVs.** Model, VIDAA version, which keys and codecs work, and screenshots. Upstream closed #1007 partly for having no screenshots or logs. Depends on people with the TVs helping out.
- **Checking the guesswork in the VIDAA adapter.** The yellow-button "native player", allowing insecure connections to some domains, and polling the on-screen keyboard are all untested guesses. They might help, might do nothing, or might cause problems on some firmware.
- **Splitting the VIDAA CSS.** `css/components-61.css` is about 1,500 lines in one file. Easier to read if split, but moving CSS around without a TV to check on can break layouts.
- **Keeping up with upstream.** Rebasing often keeps the VIDAA changes small, but every rebase can quietly break something on VIDAA unless someone retests on a TV.

### Amazon Fire TV Stick · Vega OS

1. Update to Vega OS 2.0. Follow Amazon's [Developer Mode setup](https://developer.amazon.com/docs/vega/2.0/developer-mode) and [TCP/IP instructions](https://developer.amazon.com/docs/vega/0.22/vda-over-tcpip). Note the Stick's IP address before switching Connection Mode to TCP/IP on port 5555.
2. On the same trusted network, open Nuvio TV Installer on Windows, macOS, Linux, Android, iPhone or iPad. Select **Vega OS**, enter the IP and choose a GitHub version or a local ARMv7 `.vpkg`. Choose **Install**, then **Launch**. If the release has no Vega package, use a local build. Discovery checks VDA on local SSDP devices (desktop and Android) or the local subnet (iOS). Enter the IP manually if the Stick is missing. **Logs** exports the last 128 KiB of available Nuvio logs using Amazon loggingctl. Review the file before sharing it.
3. For updates, install the newer package over the existing app. Uninstalling first can erase local data. Disable network debugging after use. Never forward port 5555 to the internet.

The app checks for newer stable GitHub releases at startup and in **Settings → About**. It prompts only when the matching ARMv7 package is available. Sideloaded builds use the Installer for installation and for native package updates; web-interface updates install on the TV itself as described below. An external scheduler can run the [Installer CLI](https://github.com/NuvioMedia/NuvioTVSmart-Installer) while VDA is reachable. See [Vega build and test notes](vega/README.md) for limitations and [Vega update notes](docs/vega-updates.md) for the update design and sources.

### Tizen, webOS and Vega self-updates

Samsung Tizen, LG webOS and Vega OS builds include the in-app self-update flow. The app checks GitHub Releases in the background and shows a banner when a newer version is available. `Settings > About` exposes the shared controls: **Automatic update banner** (on by default), **Install updates automatically** (off by default, so updates stay manual unless enabled), **Notify after automatic updates** (shown when automatic installs are on) and **Check for updates**. With automatic installs off, the banner offers manual **Download** and **Install** actions with the release size and notes. Vega uses the same flow for the web interface; its native package still uses Nuvio TV Installer (see below).

> **First manual update required:** builds up to 1.6.1 do not include the complete self-update flow, and Vega OS support starts with **Smart 1.7.0** and **Installer 2.1.0**. Universal Vega zoom and adaptive audio AutoSync arrive with **Smart 1.8.0** and **Installer 2.1.1**. Install a build with the updater **once manually** with Nuvio TV Installer or the release package for your TV. After that, compatible interface updates install directly on the TV. Use the Installer for native package changes and downgrades.

### Vega updates

For the first installation, select **Vega OS** in Installer 2.1.0 or later. Choose the GitHub release or its ARMv7 `.vpkg`. Leave the UI ZIP to the app. Installing a lower native version than the previous package or active interface pauses automatic updates. To resume, enable **Install updates automatically** in **Settings → About**.

On Vega OS 2.0 the native shell (`.vpkg`) cannot replace itself. Each release publishes the ARMv7 package together with a shell-matched web-interface archive (`NuvioTV-Vega-UI-<version>-<shell>.zip`) containing the app bundle, player chunk, CSS and translations. The in-app updater verifies the archive SHA-256 against the GitHub release digest, checks its manifest against the installed shell, stores it in IndexedDB and activates it on the next launch. A failed launch rolls back to the previous web interface or to the package's bundled UI. Updates that change native code, packaged assets or the loader get a new shell hash and are not offered as web updates: download and install those with Nuvio TV Installer (or from Amazon Appstore where available).

### Tizen updates

On Samsung Tizen, the updater reads the release WGT and its `update.json` manifest, downloads only changed files with SHA-256 verification into the app's `wgt-private` update directory, and applies the staged update automatically on the next app start. It pauses while video is playing, resumes interrupted downloads, verifies the packaged services, and falls back to the installed package if an update cannot be applied. The ordinary flow uses the shell 2 updater; TVs on an older build or without shell 2 need the one manual update to 1.6.2 described above. When installing an older version, turn off **Install updates automatically** first; the installer asks for confirmation and the new loader turns automatic installs off on the first start after a downgrade.

### webOS updates

On LG webOS 5+, the app checks GitHub Releases and updates itself without Homebrew Channel or any other third-party app. The packaged companion service downloads the release IPK into the developer staging area, verifies its SHA-256 against the GitHub release digest, and installs it through LG's own `com.webos.appInstallService/dev/install` service via `luna-send-pub`. The app closes during the install and the detached updater reopens it when the new version is ready. Automatic installs wait until the app is idle, and the next launch shows the release notes when **Notify after automatic updates** is enabled. A Developer Mode or rooted setup is still required to install the app in the first place. Builds up to 1.6.1 do not contain the direct updater, so the one-time manual update to 1.6.2 is required; after that, later releases update directly on the TV.

On webOS 3/4, where the companion service is unavailable, the app uses Homebrew Channel when it is present and otherwise keeps the manual installer prompt and the IPK from GitHub Releases. Updating once from an older build to a build with the direct updater still uses the previous Homebrew/manual route; later updates work directly on the TV.

See [`docs/webos-updates.md`](docs/webos-updates.md) for the API compatibility notes and sources checked on GitHub and LG documentation.

On webOS 5+, the Developer Mode session is renewed automatically, with no setting (Android TV has none). The packaged companion service schedules an hourly system activity and, through LG's official Developer Mode endpoint, renews the session when less than 40 days of its 1000 hours remain. Every app launch also checks it right away, without opening other apps; a session renewed in the last 12 hours is left alone. The session token is read locally from `/var/luna/preferences/devmode_enabled`, is only sent to `developer.lge.com`, and is never stored in app state, logs or third-party services. Rooted TVs without a Developer Mode session token are left untouched. Renewal cannot revive an already expired session or a TV that stays offline.

## Build from source

```bash
git clone https://github.com/derpwinnie/NuvioTVSmart.git NuvioTVSmart
cd NuvioTVSmart
npm install
npm run build
```

Build TV packages with:

```bash
npm run package:tizen
npm run package:tizen:store
npm run package:webos
npm run package:vidaa
# Vega SDK 2.0 on PATH
npm ci --prefix vega
npm run package:vega
```

`npm run build` emits the modern `app.bundle.js` and the ES5 `app.bundle.legacy.js`; the boot guard loads the matching bundle at runtime. Both are included in the same WGT/IPK.

`package:tizen` creates the unsigned WGT used by development and the Nuvio TV Installer. The installer signs it locally for the target TV before installation. `package:tizen:store` is a separate Seller Office build: it requires Tizen Studio/Web CLI and a configured security profile, and creates the signed Store package with the local EngineFS service included so Tizen 5+ retains torrent/P2P playback. Tizen 4 still reports P2P as unsupported at runtime. Nuvio TV is built with JavaScript, HTML, CSS, and platform TV APIs. Building requires Node.js and npm; package installation additionally requires the relevant Tizen or webOS tools.

`npm run test:vidaa` builds and packages the VIDAA version, then runs its tests.

## Thanks

- [@loggie86](https://github.com/loggie86) for testing on a real Hisense TV and figuring out a lot of the launcher and backend details.
- [@Empi9245](https://github.com/Empi9245) for the VIDAA 9 fixes and the real-TV tested rework this fork now builds on (smooth remote navigation, lazy image loading, keyboard, playback and packaging), plus [Sidee](https://github.com/Empi9245/Sidee).

## License

[GNU General Public License v3.0](./LICENSE)
