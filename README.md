<div align="center">

<img src="src-tauri/icons/128x128@2x.png" width="96" alt="Frequency logo" />

# Frequency

**Your media library, on your PC.**
A fast, offline desktop library and player for the music, videos, talks and podcasts you're allowed to keep.

Built with [Tauri 2](https://tauri.app), React and Rust · Windows 10/11 · MIT licensed

![Frequency: library, recently saved and the player](docs/screenshots/library.png)

</div>

---

## Features

- **A music app for your own files.** Library with cards and a track table, playlists with artwork collages, artists grouped by creator, tags and folders.
- **Save without waiting.** Paste a link into the search box and press <kbd>Enter</kbd>: a card appears at once and a ring fills while it saves in the background, as **MP4** (up to 4K) or **MP3** (320/192/128 kbps). Queue as many as you like. Works with [many sites](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md) via yt-dlp.
- **Save whole playlists and albums from a link, in their original order.** Paste a playlist link and pick what to keep: everything is checked except unavailable items, things already in your library are not saved twice, and a matching playlist appears in Frequency. Pasting a single item that belongs to a playlist saves just that item and offers "Save all". Playlists download two items at a time (three downloads at most overall), with one progress bar and "Cancel all" for the whole batch.
- **Plays right there.** Video and audio play inside the window on one stage, with a soft ambient glow taken from the picture, a scrubbable timeline, speed, volume, fullscreen and keyboard shortcuts.
- **Music that never stops.** When a track ends the next one starts; a playlist starts over from the top.
- **Mini player.** Close or minimize the window and a small player stays on the desktop: play/pause, stop, next, volume, and a little video screen for videos. Drag it anywhere.
- **Listen on your phone.** Turn it on in Settings, scan the QR code, and your phone gets a player for the whole library over your Wi-Fi: playlists, lock-screen controls, videos, and it never stops between tracks. No app, no account, nothing leaves your network.
- **Phone app, from anywhere.** With the Frequency app for Android, your phone reaches the library over mobile data too: scan one pairing code, and it connects straight to your PC, end-to-end encrypted, with no port forwarding or account. Built in since 0.7.0.
- **Send links from your phone.** Paste a link on the phone's **Add** tab and choose **Save** (the PC downloads it, playlists included) or **Stream** (the PC adds it for streaming, with a link-player add-on). The PC handles it exactly like a link pasted into its search box, and the phone shows the progress.
- **Right-click everything.** Play next, add to playlist, save again as MP3/MP4, show in folder, copy link and more.
- **Discord status (optional).** "Listening to Frequency" with title, artwork and time on your Discord profile.
- **Portable library.** Everything lives in one folder with a small `library.json` next to the files. Copy the folder to another PC and your library comes back as it was. Other folders (NAS, other drives) can be added as sources.
- **Private by design.** No account, no telemetry, no ads. The only network traffic is to the sites you save from, GitHub to fetch yt-dlp, and the update check (plus your own phone, if you turn that on, the relay and lookup servers of "Phone app (anywhere)" if you turn that on, and whatever add-ons you install do).

| Video plays in the window | Mini player on the desktop |
| --- | --- |
| ![Video player](docs/screenshots/player-video.png) | ![Mini player](docs/screenshots/mini-player-desktop.png) |

| Playlists | Right-click menu |
| --- | --- |
| ![Playlist](docs/screenshots/playlist.png) | ![Context menu](docs/screenshots/context-menu.png) |

<sub>Screenshots show Creative Commons media: see [Credits](#credits).</sub>

## Listen on your phone

Settings → **Listen on your phone** → turn on "Stream your library to devices on your Wi-Fi". Frequency starts a small web server on your local network and shows a QR code; point the phone's camera at it and the player opens in the browser. "Add to Home Screen" puts it next to your apps.

- The phone has to be on the **same Wi-Fi** as the PC, and the PC on with Frequency running (the tray is enough).
- The first time, Windows may ask whether Frequency may communicate on **private networks**. Allow it, or phones can't connect.
- The link contains a **private key**. Anyone with it on your network can play your library, so don't share it. **New link** makes a fresh one and locks out every phone that used the old one.
- It works only inside your network, over plain HTTP on port 47800 (or a free one if that's taken). From outside your home, use **Phone app (anywhere)** below, or [Tailscale](https://tailscale.com) (its address shows up as a choice next to the Wi-Fi one).
- Lock-screen and notification controls work through the browser's Media Session API. iOS may pause videos when the screen locks; audio keeps playing.
- **Send links from your phone:** the **Add** tab takes a link and sends it to the PC. **Save** downloads it there (MP4 or MP3, in the quality you pick; a playlist link saves the whole playlist in its order and makes a matching playlist), **Stream** adds it to the library for streaming (only offered while a link-player add-on runs). Both start from what the PC's title bar has selected, run through the same queue as links pasted on the PC (three downloads at a time), and the list below the form shows each link's progress. New items show up in the phone's library when they're ready. The browser can't read the clipboard over plain HTTP, so paste into the field with a long press.

### Phone app (anywhere)

Settings → **Listen on your phone** → turn on **Phone app (anywhere)**. Frequency shows a pairing code; scan it in the Frequency app for Android. From then on the phone reaches your library wherever it is, on Wi-Fi or mobile data, as long as the PC is on with Frequency running (the tray is enough). It doesn't need "Stream your library to devices on your Wi-Fi": nothing extra listens on your network.

- **How it connects.** Phone and PC use [iroh](https://github.com/n0-computer/iroh): an encrypted QUIC connection straight between the two (UDP hole punching) whenever the networks allow it, and a relay when they don't. Settings shows each connected phone and whether it is connected **directly** or **through the relay**, with its round trip.
- **Our servers.** The relay is `relay.lagano.dev`, and devices look each other up on `dns.lagano.dev` (pkarr), both run by the Frequency developer. The PC publishes its current addresses there under its public key so the phone can find it; the relay carries traffic only when a direct path can't be made.
- **Privacy.** Everything between phone and PC is end-to-end encrypted with TLS 1.3, also through the relay. The relay and lookup servers never see your library, titles or files; they see IP addresses, public keys, timing and the amount of traffic.
- **Pairing.** The code holds this PC's public key and a random 32-byte secret. The phone proves it knows the secret on every connection (HMAC bound to both devices' keys), so the secret itself never crosses the network. A phone without a valid proof is disconnected, and more than 20 wrong proofs a minute turn further attempts away. **New pairing code** replaces the secret; every paired phone has to scan again.
- **What a phone can do.** The same as the phone page on your Wi-Fi: list the library, play and seek media and artwork, and send links. Nothing else on the PC is reachable.
- **Windows Firewall.** Direct connections arrive as UDP, which Windows drops for programs without a rule. The first time you turn the feature on, Frequency asks Windows once (an administrator prompt) for an inbound UDP rule for Frequency itself, named *Frequency phone app*. Say no and phones still connect, through the slower relay; the card then offers **Allow in Windows Firewall**.
- **From the add-on.** Until 0.7.0 this was the *Remote access* add-on. Frequency takes over its pairing on the first start (phones paired with the add-on keep working, no new scan), turns the add-on off and says so once in Settings. Its files stay until you remove it under Add-ons.

## Add-ons

Add-ons are separate programs that add features to Frequency. Install one from Settings → **Add-ons** → "Install add-on…" by picking its `.zip`; a confirmation shows who made it and what it can do before anything is installed. Each add-on can be turned off, configured or removed on its card.

Add-ons run on your PC with the same rights as Frequency, so only install ones you trust. They talk to Frequency only over `127.0.0.1` with a secret that changes on every start, and they end when Frequency ends.

An add-on can also let Frequency play links without saving them: its items then show up in your library with a small cloud, can go into playlists, and can be kept offline later with one click.

Find add-ons on the [Frequency add-ons page](https://frequency-l7r7ro.lagano.dev/addons).

**Writing an add-on:**

- [docs/creating-addons.md](docs/creating-addons.md): step-by-step guide, from a first add-on in Rust or JavaScript to packing, testing and publishing.
- [docs/addons-agent-spec.md](docs/addons-agent-spec.md): the contract as checklists, tests and a reference implementation, written for coding agents.
- [docs/addons.md](docs/addons.md): the reference for the package format, manifest, lifecycle, protocol and security model.
- [`addons/hello/`](addons/hello): a complete example add-on with a script that builds and packs it.
- [`scripts/check-addon.mjs`](scripts/check-addon.mjs): checks a package against Frequency's install rules; with `--run` it also starts the add-on and tests the protocol.

## Use it responsibly

Frequency is a tool for managing and playing media **you are allowed to keep**: your own uploads, content under a licence that allows it (such as Creative Commons), podcasts their creators offer for download, or private copies where the law where you live allows them. Many platforms forbid downloading in their terms of service; following them is up to you. Don't share downloaded files, share links.

The authors don't host, provide or distribute any media and aren't responsible for how the software is used.

## Install

**Download:** the official signed Windows installer is at [frequency-l7r7ro.lagano.dev](https://frequency-l7r7ro.lagano.dev). It is built from this repository and updates itself: Frequency checks for a new version shortly after launch and every few hours, and asks before installing it (Settings → Updates shows the version and a "Check for updates" button).

**Or build it yourself** from this repository, below.

## Build from source

**Requirements**

| Tool | Why |
| --- | --- |
| Windows 10/11 + [WebView2](https://developer.microsoft.com/microsoft-edge/webview2/) | Target platform; WebView2 ships with Windows 11 |
| [Node.js](https://nodejs.org) 18+ | Front-end tooling |
| [Rust](https://rustup.rs) (stable) + MSVC build tools | The desktop app |
| [ffmpeg](https://ffmpeg.org) on `PATH` (optional) | MP3 conversion and high-resolution MP4 merging (`winget install Gyan.FFmpeg`). Without it, Frequency saves 720p MP4 and disables MP3. |

`yt-dlp` is **not** a requirement: on first launch Frequency downloads the current release into its app-data folder and keeps it up to date.

```bash
git clone https://github.com/GrahichDEV/frequency.git
cd frequency
npm install
npm run app          # development: Vite + hot reload + the real window
npm run app:build    # installer: src-tauri/target/release/bundle/nsis/Frequency_<version>_x64-setup.exe
```

Without the maintainer's signing setup, builds are unsigned (the build prints a warning and carries on), so Windows SmartScreen will ask before the first run of your installer.

## Configuration

Optional settings go in a `.env` file in the project root (copy `.env.example`):

| Variable | Effect |
| --- | --- |
| `VITE_DISCORD_CLIENT_ID` | Application ID of your own app at the [Discord Developer Portal](https://discord.com/developers/applications). Turns on the Discord status setting. Empty = feature hidden. |

Environment variables read at launch:

| Variable | Effect |
| --- | --- |
| `FREQUENCY_YTDLP` | Path to a specific `yt-dlp` binary instead of the managed copy |
| `FREQUENCY_COOKIES` | Path to a `cookies.txt`, for sites that need you to be signed in |

## Where files go

Your library lives in one folder (default `%USERPROFILE%\Downloads\Frequency`, changeable in Settings):

```
Frequency\
  Big Buck Bunny [aqz-KE-bpKQ].mp4
  Big Buck Bunny [aqz-KE-bpKQ].mp3
  library.json        ← index, playlists, tags; paths relative to this folder
  artists\            ← cached artist pictures
```

File names keep the source's video id so the same item is never saved twice; the app shows clean titles. A playlist batch lives only while Frequency runs: if you quit in the middle, items that already finished stay in the library and the playlist, the rest is simply not saved (paste the link again to pick them up; finished ones show as "In your library"). Crashes, if any, are written to `%LOCALAPPDATA%\Frequency\crash.log`.

The app identifier is `com.grabbit.desktop` (settings live in `%APPDATA%\com.grabbit.desktop`). It comes from the app's earlier name and is kept so existing installs keep their settings and update in place. For the same reason a library in `Downloads\Grabbit` is moved to `Downloads\Frequency` once on first launch.

## How it works

```
React UI (src/)                         Rust core (src-tauri/src/)
  title bar, library, player ──invoke──▶ commands.rs   library.json, settings, folders
  mini player window (mini.html)        jobs.rs       one job = one yt-dlp process, progress parsing
  listen("download://progress") ◀─────  tooling.rs    finds/installs yt-dlp, probes ffmpeg
                                        mini.rs       when the mini player shows, where it sits
                                        discord.rs    Discord Rich Presence over local IPC
                                        phone/        "Listen on your phone": LAN web server (axum)
                                        phone/remote/ "Phone app (anywhere)": iroh endpoint, pairing
                                        addons/       add-on packages, processes and the addon:// proxy
                                          │
Phone browser (page in src-tauri/phone/)  │  HTTP on your Wi-Fi: /api/library,
  library, playlists, player ◀────────────┘  /media/<id> and /art/<id> with range requests,
  "Add" tab ───────────────────────────────▶ /api/send ─▶ event phone://send ─▶ main window
```

The phone player is a plain HTML/CSS/JS page embedded in the binary. It asks for the library as JSON and streams files by opaque id; the server never accepts a path from the phone and only serves files that are in the library. A key from the QR code becomes an HttpOnly cookie on the first visit; everything else answers 401 without it. A link sent from the phone (`POST /api/send`: http/https only, at most 2000 characters, 30 per minute) is handed to the main window as a `phone://send` event; the window runs it through the title bar's own code (queue, playlists, add-on calls) and reports progress back with `phone_send_update`, which the phone reads from `/api/sends`.

"Phone app (anywhere)" (`phone/remote/`) answers the same routes for the Android app without a TCP listener: each request arrives as one QUIC stream over iroh (directly or through `relay.lagano.dev`), is checked against a short allowlist (`/api/library`, `/api/capabilities`, `/api/sends`, `/api/send`, `/media/<id>`, `/art/<id>`, `/addon/<id>/…`) and then runs through the phone server's own router in-process, with the phone key added as its cookie. The wire format and pairing link are shared with the phone app and must stay compatible.

Media plays straight from disk through Tauri's asset protocol (HTTP range requests, so seeking never loads the whole file). The mini player is a second, transparent always-on-top window that mirrors the main player over Tauri events; audio always comes from the main window.

## Project layout

```
src/                  React + TypeScript UI
  App.tsx             shell state: library, downloads, player, settings
  components/         title bar, sidebar, library views, player, settings, context menu
  lib/                playback, mini player sync, Discord status, updates, formatting
  mini/               the mini player window
src-tauri/            Rust: commands, download jobs, tooling, tray, mini player, Discord, phone server
  phone/              the phone player page (HTML/CSS/JS + icons), embedded at build time
  signing/            code signing hook for release builds (skipped when not set up)
addons/hello/         example add-on (its own Cargo project) + pack.ps1
docs/                 add-ons: addons.md (reference), creating-addons.md (guide),
                      addons-agent-spec.md (contract for coding agents)
scripts/              make_icon.py (icon source), build-signed.mjs + release.mjs (releases),
                      check-addon.mjs (add-on package checker)
```

## Contributing

Issues and pull requests are welcome. Please keep changes focused, run `npm run build` and `cargo check` (in `src-tauri`) before opening a PR, and describe what you tested. By contributing you agree that your contribution is licensed under the MIT License.

## Credits

Built on [Tauri](https://tauri.app), [React](https://react.dev), [yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense) and [ffmpeg](https://ffmpeg.org) (installed separately, under its own licence).

Media in the screenshots, all under the [Creative Commons Attribution](https://creativecommons.org/licenses/by/3.0/) licence:
*Big Buck Bunny*, *Cosmos Laundromat*, *Caminandes 3: Llamigos* and *Glass Half* by the Blender Foundation / Blender Studio · *Caminandes 1: Llama Drama* by Pablo Vazquez / Blender Foundation · Blender talks by Blender · "MYSTERY" by JustinBeats.

## Maintainers: releases

```bash
npm run release:build   # signed installer + updater signature
npm run release         # publish
```

`release:build` needs the updater signing key at `%USERPROFILE%\.tauri\frequency-updater.key` (or `TAURI_SIGNING_PRIVATE_KEY_PATH` / `TAURI_SIGNING_PRIVATE_KEY`) and Azure Artifact Signing: the variables `AZURE_TENANT_ID`, `AZURE_CLIENT_ID`, `AZURE_CLIENT_SECRET` plus `src-tauri/signing/metadata.json` (copy `metadata.example.json`; gitignored), see `src-tauri/signing/sign.ps1`. It sets `FREQUENCY_REQUIRE_SIGNING=1`, so a release fails instead of shipping unsigned, and turns on `bundle.createUpdaterArtifacts` for that build only. The result is `src-tauri/target/release/bundle/nsis/Frequency_<version>_x64-setup.exe` plus its `.sig`.

`release` uploads the installer to lagano storage with the [lagano CLI](https://lagano.dev) (folder linked with `lagano link frequency-l7r7ro`) and updates `releases/latest.json` (website download button) and `releases/update/windows-x86_64.json` (in-app updater). Bump the version in `tauri.conf.json`, `package.json` and `src-tauri/Cargo.toml` first.

**Forks:** for your own builds, change or remove `plugins.updater` (endpoints and pubkey) in `src-tauri/tauri.conf.json`, and `bundle.windows.signCommand` together with `src-tauri/signing/`. Otherwise your build would look for updates from the official channel.

## License

[MIT](LICENSE) © 2026 Samin Grahich
