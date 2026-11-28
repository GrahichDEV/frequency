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
- **Plays right there.** Video and audio play inside the window on one stage, with a soft ambient glow taken from the picture, a scrubbable timeline, speed, volume, fullscreen and keyboard shortcuts.
- **Music that never stops.** When a track ends the next one starts; a playlist starts over from the top.
- **Mini player.** Close or minimize the window and a small player stays on the desktop: play/pause, stop, next, volume, and a little video screen for videos. Drag it anywhere.
- **Right-click everything.** Play next, add to playlist, save again as MP3/MP4, show in folder, copy link and more.
- **Discord status (optional).** "Listening to Frequency" with title, artwork and time on your Discord profile.
- **Portable library.** Everything lives in one folder with a small `library.json` next to the files. Copy the folder to another PC and your library comes back as it was. Other folders (NAS, other drives) can be added as sources.
- **Private by design.** No account, no telemetry, no ads. The only network traffic is to the sites you save from and, once, GitHub to fetch yt-dlp.

| Video plays in the window | Mini player on the desktop |
| --- | --- |
| ![Video player](docs/screenshots/player-video.png) | ![Mini player](docs/screenshots/mini-player-desktop.png) |

| Playlists | Right-click menu |
| --- | --- |
| ![Playlist](docs/screenshots/playlist.png) | ![Context menu](docs/screenshots/context-menu.png) |

<sub>Screenshots show Creative Commons media: see [Credits](#credits).</sub>

## Use it responsibly

Frequency is a tool for managing and playing media **you are allowed to keep**: your own uploads, content under a licence that allows it (such as Creative Commons), podcasts their creators offer for download, or private copies where the law where you live allows them. Many platforms forbid downloading in their terms of service; following them is up to you. Don't share downloaded files, share links.

The authors don't host, provide or distribute any media and aren't responsible for how the software is used.

## Install

**Download:** the official signed Windows installer is at [frequency-l7r7ro.lagano.dev](https://frequency-l7r7ro.lagano.dev) (it also adds an optional account with a links-only library backup and shared playlists, which aren't part of this repository).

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

Builds are unsigned, so Windows SmartScreen will ask before the first run of your installer.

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

File names keep the source's video id so the same item is never saved twice; the app shows clean titles. Crashes, if any, are written to `%LOCALAPPDATA%\Frequency\crash.log`.

## How it works

```
React UI (src/)                         Rust core (src-tauri/src/)
  title bar, library, player ──invoke──▶ commands.rs   library.json, settings, folders
  mini player window (mini.html)        jobs.rs       one job = one yt-dlp process, progress parsing
  listen("download://progress") ◀─────  tooling.rs    finds/installs yt-dlp, probes ffmpeg
                                        mini.rs       when the mini player shows, where it sits
                                        discord.rs    Discord Rich Presence over local IPC
```

Media plays straight from disk through Tauri's asset protocol (HTTP range requests, so seeking never loads the whole file). The mini player is a second, transparent always-on-top window that mirrors the main player over Tauri events; audio always comes from the main window.

## Project layout

```
src/                  React + TypeScript UI
  App.tsx             shell state: library, downloads, player, settings
  components/         title bar, sidebar, library views, player, settings, context menu
  lib/                playback, mini player sync, Discord status, formatting
  mini/               the mini player window
src-tauri/            Rust: commands, download jobs, tooling, tray, mini player, Discord
scripts/make_icon.py  regenerates the icon source
```

## Contributing

Issues and pull requests are welcome. Please keep changes focused, run `npm run build` and `cargo check` (in `src-tauri`) before opening a PR, and describe what you tested. By contributing you agree that your contribution is licensed under the MIT License.

## Credits

Built on [Tauri](https://tauri.app), [React](https://react.dev), [yt-dlp](https://github.com/yt-dlp/yt-dlp) (Unlicense) and [ffmpeg](https://ffmpeg.org) (installed separately, under its own licence).

Media in the screenshots, all under the [Creative Commons Attribution](https://creativecommons.org/licenses/by/3.0/) licence:
*Big Buck Bunny*, *Cosmos Laundromat*, *Caminandes 3: Llamigos* and *Glass Half* by the Blender Foundation / Blender Studio · *Caminandes 1: Llama Drama* by Pablo Vazquez / Blender Foundation · Blender talks by Blender · "MYSTERY" by JustinBeats.

## License

[MIT](LICENSE) © 2026 Samin Grahich
