# Add-ons

Add-ons are separate programs that add features to Frequency. They are distributed on their own, as a `.zip` package, and installed from **Settings → Add-ons → Install add-on…**. Frequency starts each enabled add-on as a child process on the same PC and talks to it over HTTP on `127.0.0.1`.

This document is the reference for add-on authors and for anyone reviewing how add-ons are run. The example add-on in [`addons/hello/`](../addons/hello) implements everything described here in about 250 lines of Rust.

- New to add-ons? Start with the step-by-step guide, [creating-addons.md](creating-addons.md).
- Building one with a coding agent? Give it [addons-agent-spec.md](addons-agent-spec.md): the same contract as checklists, with tests and a reference implementation.
- [`scripts/check-addon.mjs`](../scripts/check-addon.mjs) checks a package against the rules below and, with `--run`, starts it and tests the protocol.

Add-ons need Frequency 0.5.0 or newer; the `remote-access` capability needs 0.6.0.

- [Concepts](#concepts)
- [The package](#the-package)
- [Manifest reference](#manifest-reference)
- [Lifecycle](#lifecycle)
- [Environment variables](#environment-variables)
- [Protocol v1](#protocol-v1)
- [Capabilities](#capabilities)
  - [link-player](#link-player)
  - [remote-access](#remote-access)
- [How Frequency reaches an add-on](#how-frequency-reaches-an-add-on)
- [Security model](#security-model)
- [Building and packing the example](#building-and-packing-the-example)
- [Versioning rules](#versioning-rules)

## Concepts

| Term | Meaning |
| --- | --- |
| **Add-on** | A program plus a `manifest.json`, packed as a `.zip`. Written in any language. |
| **Host** | The part of Frequency that installs, starts, watches and stops add-ons (`src-tauri/src/addons/`). |
| **Capability** | A named feature an add-on offers (`example`, `link-player`, `remote-access`). The UI looks for capabilities, never for particular add-ons. |
| **Protocol** | The HTTP API between Frequency and an add-on. Versioned by the manifest's `api` field; this document describes version **1**. |

An add-on owns no UI of its own inside Frequency. It offers capabilities; Frequency decides how to present them. Settings are declared in the manifest and rendered by Frequency.

## The package

A package is a `.zip` file with `manifest.json` **at the root** and the add-on's files next to it:

```
hello-1.0.0.zip
  manifest.json
  hello.exe
```

Limits, checked before and during extraction:

| Limit | Value |
| --- | --- |
| Package size | 200 MB |
| Entries (files and folders) | 2000 |
| Unpacked size | 1 GB |
| `manifest.json` size | 256 KB |

Entry names must be relative paths of at most 260 bytes: no absolute paths, drive letters or other `:`, `..`, empty or `.` components, reserved Windows names (`CON`, `NUL`, `COM1`, … also with an extension), the characters `< > " | ? *` or control characters, names ending in a dot or space, or symbolic links. The same name may not appear twice; names are compared without regard to case, as Windows does. The program named in `entry` must be in the package under exactly that name (the comparison is case-sensitive, `\` and `/` count as the same). A package that breaks any of these rules is rejected as a whole; nothing is installed.

Installing unpacks into a staging folder next to the install folder, checks the unpacked manifest again, and then renames the folder into place, so an install either completes or leaves the previous version untouched.

### Where things live

All paths are inside Frequency's app data folder (`%APPDATA%\com.grabbit.desktop` on Windows):

| Path | Contents |
| --- | --- |
| `addons/<id>/` | The unpacked package. Replaced as a whole on update. Treat it as read-only. |
| `addons-data/<id>/` | The add-on's own data (caches, databases). Kept across updates; on removal the user chooses whether to keep it (default: keep). |
| `addons.json` | `{ "<id>": { "enabled": true, "settings": { … } } }`, written by Frequency. |

## Manifest reference

```json
{
  "manifest": 1,
  "id": "hello",
  "name": "Hello",
  "version": "1.0.0",
  "author": "Frequency contributors",
  "description": "An example add-on.",
  "homepage": "https://example.org/hello",
  "minFrequency": "0.5.0",
  "api": 1,
  "entry": { "windows-x86_64": "hello.exe" },
  "capabilities": ["example"],
  "settings": [
    { "key": "greeting", "type": "string", "label": "Greeting", "hint": "The first word.", "default": "Hello" },
    { "key": "shout", "type": "bool", "label": "Shout", "default": false },
    { "key": "ending", "type": "choice", "label": "Ending", "default": "!",
      "options": [ { "value": "!", "label": "Exclamation mark" }, { "value": ".", "label": "Full stop" } ] }
  ]
}
```

| Field | Required | Rules |
| --- | --- | --- |
| `manifest` | yes | Format version of this file. Must be `1`. |
| `id` | yes | `^[a-z0-9][a-z0-9-]{2,39}$`. Unique; installing a package with an installed id is an update. |
| `name` | yes | Up to 60 characters, no control characters. Leading and trailing spaces are trimmed (this applies to every text field). |
| `version` | yes | [Semantic version](https://semver.org) (`1.0.0`, `2.1.0-beta.1`), at most 64 characters. No `v` prefix. |
| `author` | no | Up to 80 characters. Shown on the install sheet. |
| `description` | no | Up to 400 characters. |
| `homepage` | no | An `http://` or `https://` link of at most 300 characters, without spaces. |
| `minFrequency` | no | Oldest Frequency version the add-on runs on. Older Frequency builds refuse to install it. Pre-release tags of Frequency are ignored for this check. Add-ons exist since 0.5.0, so use at least `0.5.0` (`0.6.0` with `remote-access`). |
| `api` | yes | Protocol version the add-on speaks. This build speaks `1`. |
| `entry` | yes | Program to start, per platform, as a relative path inside the package (no `..`, no `:`, at most 260 bytes). Keys: `windows-x86_64`, `windows-aarch64`, `macos-x86_64`, `macos-aarch64`, `linux-x86_64`, `linux-aarch64`. A package without an entry for the user's platform is refused. The program is started directly, with no arguments, so it must be an executable (not a script). |
| `capabilities` | no | Known capabilities, see [Capabilities](#capabilities). Unknown ones are ignored and shown to the user as a warning; the add-on still installs. |
| `settings` | no | Up to 50 fields, see below. |

### Settings fields

| Key | Rules |
| --- | --- |
| `key` | 1–40 characters of `A–Z a–z 0–9 _ - .`, unique. |
| `type` | `string`, `bool` or `choice`. |
| `label` | Up to 80 characters. |
| `hint` | Optional, up to 200 characters. |
| `default` | Must match the type. Defaults when missing: `""`, `false`, the first option. |
| `options` | `choice` only: 1–50 `{ "value", "label" }` pairs with unique, non-empty values of at most 100 bytes, and labels of up to 80 characters. |

Frequency always sends the **full** settings object: every declared key, with the stored value when it still fits the schema and the default otherwise. String values, defaults included, are at most 2000 bytes of UTF-8.

## Lifecycle

1. **Install.** The user picks a `.zip`. Frequency reads and validates the manifest and shows a confirmation sheet: name, author, version, capabilities in plain words, homepage, and the warning *"Add-ons are programs from third parties. They run on your PC with the same rights as Frequency. Only install add-ons you trust."* On **Install**, the package is unpacked as described above. A new add-on starts enabled; an update keeps its on/off state, settings and data folder (a running copy is stopped for the update and started again).
2. **Start.** Enabled add-ons start when Frequency starts and when the user turns them on. Frequency runs the `entry` program with the working directory set to the install folder, no console window, stdin closed, and the [environment variables](#environment-variables) below.
3. **Ready.** The add-on binds `127.0.0.1` on a port of its choice (port `0` lets the OS pick) and prints exactly one line to **stdout**:

   ```json
   {"ready":true,"port":53124,"api":1}
   ```

   Blank lines before it are skipped. The line must arrive within **10 seconds** and `api` must equal the manifest's `api`; otherwise the add-on is stopped and marked **failed**. Lines printed to stdout afterwards go into the add-on's log, like stderr. Lines on **stderr** are kept (the last 40, each cut to 500 characters); when the add-on fails, Settings shows the reason and the last 12 lines, so write useful diagnostics there. Frequency adds its own notes to the same log, starting with `[frequency]`. A running add-on's log is not shown.
4. **Running.** Frequency sends requests as described in [Protocol v1](#protocol-v1).
5. **Settings change.** Saved to `addons.json`, then sent to the running add-on with `POST /v1/settings` (timeout 10 seconds). The next start also gets them in `FREQUENCY_ADDON_SETTINGS`.
6. **Library folder change.** Running add-ons are restarted so that `FREQUENCY_LIBRARY_DIR` is current.
7. **Stop.** When the user turns an add-on off, removes or updates it, or quits Frequency: `POST /v1/shutdown`, then the process is killed if it is still running **2 seconds** later.
8. **Unexpected exit.** If a running add-on exits on its own, Frequency restarts it after a second, up to **3 times within 5 minutes**. The next exit in that window marks it **failed**; turning it off and on again resets the count. A restart that doesn't get ready (no valid ready line) marks it **failed** at once.
9. **Remove.** Stops the add-on and deletes `addons/<id>/`. The data folder and stored settings are kept unless the user ticks *Also delete its settings and saved data*.

Statuses shown in Settings: **Off** (disabled), **Starting…**, **Running**, **Stopped**, **Failed** (with the reason and the stderr tail).

## Environment variables

| Variable | Value |
| --- | --- |
| `FREQUENCY_ADDON_TOKEN` | Bearer token for this run: 32 random bytes, base64url without padding (43 characters). New on every start. |
| `FREQUENCY_ADDON_ID` | The add-on's id. |
| `FREQUENCY_ADDON_DATA` | Absolute path of `addons-data/<id>/` (created before the start). Write your files here, not into the install folder. |
| `FREQUENCY_ADDON_SETTINGS` | The full settings object as JSON. |
| `FREQUENCY_ADDON_API` | The protocol version Frequency expects (same as the manifest's `api`). |
| `FREQUENCY_LIBRARY_DIR` | The user's current library folder. |
| `FREQUENCY_VERSION` | Frequency's version, e.g. `0.4.0`. |
| `FREQUENCY_YTDLP` | Path of the `yt-dlp` Frequency manages, when one is installed. Unset otherwise. |
| `FREQUENCY_FFMPEG` | Path of the `ffmpeg` Frequency uses, when one was found. Unset otherwise. |

The other variables of Frequency's own environment are inherited. Add-ons that need `yt-dlp` or `ffmpeg` should use these paths instead of shipping their own copy, and handle the variable being unset (Frequency installs `yt-dlp` on first use; `ffmpeg` is optional).

## Protocol v1

Plain HTTP/1.1 on `127.0.0.1:<port>`. Every request from Frequency carries

```
Authorization: Bearer <FREQUENCY_ADDON_TOKEN>
```

and an add-on **must** answer `401` to any request without exactly that header (compare in constant time). All routes live under `/v1/`. JSON bodies are UTF-8 with `Content-Type: application/json`. Errors are a non-2xx status with `{"error": "A sentence for the user."}`; Frequency shows that sentence as is. Without one it shows the first 300 characters of the body, or "The add-on answered with HTTP &lt;status&gt;." Frequency gives up connecting after 3 seconds.

### Required routes

| Route | Body | Answer |
| --- | --- | --- |
| `GET /v1/health` | | `{"ok": true, "version": "<add-on version>"}`. Frequency 0.6.0 doesn't call it yet; tools such as `check-addon.mjs` and later versions do. |
| `POST /v1/settings` | the full settings object | `{"ok": true}` once applied. Any non-2xx is shown as "Saved, but the add-on didn't take the new settings". |
| `POST /v1/shutdown` | | `{"ok": true}`, then exit promptly. Frequency kills the process after 2 seconds regardless. |

### Capability routes

Each capability defines its own routes under `/v1/` (see below). Frequency's UI reaches them in two ways:

- **JSON calls** (`addons_call`): `GET`, `POST`, `PUT`, `PATCH` or `DELETE` with an optional JSON body. The answer must be JSON (an empty body counts as `null`), at most 8 MB. Timeout 120 seconds. `/v1/settings` and `/v1/shutdown` can't be called this way.
- **Media and other binary data** (`GET` only), through Frequency's proxy, see below. The add-on's answer should carry `Content-Type` and `Content-Length`, and media should support single `Range: bytes=…` requests with `206 Partial Content`, `Content-Range` and `Accept-Ranges: bytes`. Frequency forwards a `Range` header of the form `bytes=…` (digits, `-`, `,` and spaces) unchanged and passes back status, `Content-Type`, `Content-Range`, `Accept-Ranges`, `ETag` and `Last-Modified`. Redirects are not followed. Timeout 120 seconds.

## Capabilities

| Capability | Since | Status | Contract |
| --- | --- | --- | --- |
| `example` | 0.5.0 | stable | `GET /v1/hello` → `{"message": "<text>"}`. Settings shows the message on the add-on's card while it runs. For testing and as a template. |
| `link-player` | 0.5.0 | stable | Plays links without saving files: the add-on keeps a list of links and serves their audio by byte range. See [link-player](#link-player) below. |
| `remote-access` | 0.6.0 | experimental | Brings the phone server to phones outside the home network another way (a tunnel, a VPN, another relay…). Frequency tells the add-on where the phone server is and its key. Frequency's own *Phone app (anywhere)* (0.7.0) covers the common case; see [remote-access](#remote-access) below. |

Unknown capability names are ignored with a warning, so an add-on can declare a capability a newer Frequency introduces and still install on an older one.

### link-player

An add-on with this capability lets Frequency play links without saving them. The add-on owns a list of links (its "items"), resolves each one to audio when it is played, and serves that audio through the media proxy. Frequency shows the items in the library next to saved files, plays them in its own player, and lets them go into playlists.

**Items.** Every route that returns an item uses this shape:

```json
{
  "id": "5b02656703397fce",
  "url": "https://example.org/watch/123",
  "title": "A song",
  "channel": "An artist",
  "thumbnail": "https://example.org/art/123.jpg",
  "duration": 353,
  "addedAt": 1796157400243,
  "available": true,
  "note": null
}
```

| Field | Meaning |
| --- | --- |
| `id` | Opaque and stable (for example a hash of the canonical link). Characters `A–Z a–z 0–9 - _`, at most 64. |
| `url` | The canonical page link (what "Open source link" opens and "Keep offline" downloads). |
| `title`, `channel` | Strings; `channel` may be `null`. |
| `thumbnail` | An `https://` image link or `null`. |
| `duration` | Seconds or `null`. |
| `addedAt` | Milliseconds since the epoch; the library sorts by it. |
| `available` | `false` when the item can't be played (private, removed, blocked…). Frequency greys it out. |
| `note` | A sentence for the user when `available` is `false`, else `null`. |

**Routes** (all with the bearer token; errors are `{"error": "…"}` as everywhere):

| Route | Body | Answer |
| --- | --- | --- |
| `POST /v1/link/resolve` | `{"url"}` | `{"item"}`: details only, nothing is saved. Frequency 0.6.0 doesn't call it yet. |
| `GET /v1/link/items` | | `{"items": [item, …]}`: the saved list. |
| `POST /v1/link/items` | `{"url", "title"?, "channel"?, "thumbnail"?, "duration"?}` | `{"item"}`: resolves the link and saves it. The same link again returns the saved item (idempotent by canonical link). When `title` is given (Frequency does this for playlist entries it already listed), the add-on may save the given details at once and resolve on first play. A link that can't be played at all is either saved with `available: false` and a `note`, or refused with a `4xx` and an error. |
| `DELETE /v1/link/items/{id}` | | `204`. |
| `GET /v1/link/media/{id}` | (`Range` header) | The audio, through the media proxy. `206 Partial Content` with `Content-Range`, `Content-Length`, `Content-Type` (`audio/mp4`, `audio/webm`, …) and `Accept-Ranges: bytes` for range requests; `200` with `Content-Length` for full ones. The total length must be known. An item that turns out to be unplayable answers `410` with an error (and is marked unavailable in the list). |
| `POST /v1/link/prefetch/{id}` | | `204`. Get ready to play this item soon (resolve it now). With `?force=1`, drop whatever is cached and resolve it again. |

**Storage.** The add-on keeps its list in `<FREQUENCY_LIBRARY_DIR>/<add-on id>.json` (for example `{"version": 1, "items": […]}`) so it moves with the library folder, and writes it atomically (temporary file, then rename). The file holds links and their details only, never media addresses or media.

**Settings.** If the add-on declares a `choice` setting with the key `quality`, Frequency also shows it in the title bar while pasted links are set to Stream.

**What Frequency does with it** (only while an enabled, running add-on has this capability; otherwise nothing of this shows):

- The title bar gets a *Stream | Save* toggle next to *MP4 | MP3*, remembered between launches. With Stream on, Enter on a pasted link calls `POST /v1/link/items` and starts playing the item; with Save on it downloads as before. A whole playlist still opens the playlist panel, which then also offers *Stream all* (`POST /v1/link/items` per chosen entry, with the details it already has).
- Items appear in the library among saved files with a cloud mark, and under a *Streaming* filter chip. They play with `src = http://addon.localhost/<id>/v1/link/media/<item id>` as audio, with title, artist and artwork in the player, mini player and media controls. About 15 seconds before the end of a track Frequency calls `prefetch` for the next item in the queue. On a media error it calls `prefetch?force=1`, reloads at the same position once, and otherwise skips to the next track.
- Playlists store an item as `addon:<add-on id>:<item id>` in `paths` (in `library.json`). These entries are kept when the add-on is off or removed; they show as unavailable until it runs again.
- *Keep offline* downloads the item's `url` as MP3 through Frequency's own downloader, puts the new file in place of the `addon:` entry in every playlist, and then calls `DELETE /v1/link/items/{id}`. *Remove from streaming* calls `DELETE` and takes the entry out of playlists.
- With "Listen on your phone" on, the phone's library also lists the items of every running link-player add-on (`art` = `thumbnail` when it is an `https://` link; items with `available: false` or an id outside `A–Z a–z 0–9 - _` are left out) and plays them through `/addon/<id>/v1/link/media/<item id>`. That listing waits at most 5 seconds for `GET /v1/link/items`.
- A link sent from the phone with **Stream** reaches the add-on the same way as one pasted on the PC: the main window calls `POST /v1/link/items` (a playlist link: one call per entry, like "Stream all"). Nothing new to implement.

In the frontend, `useAddons()` (`src/lib/addons.tsx`) exposes the installed add-ons, the running ones, `hasCapability(cap)` and `withCapability(cap)`, and `addonUrl(id, path)` builds the proxied media URL.

### remote-access

**Frequency has its own remote access since 0.7.0.** Settings › Listen on your phone › *Phone app (anywhere)* connects the Frequency phone app peer to peer (iroh, with the relay `relay.lagano.dev`); see the README. This capability is for **alternatives**: another tunnel, a VPN, a different relay or phone app. The first-party *Remote access* add-on (id `remote`) that this feature grew out of is switched off and never started by 0.7.0 and later. If the built-in feature and a `remote-access` add-on are both on, both run (they are separate ways in), but Settings shows only the built-in pairing code, with a note that the add-on is running too.

An add-on with this capability makes "Listen on your phone" reachable from outside the home network, for example over a tunnel to a phone app. It does that by forwarding requests to the phone server on this PC, so it needs the server's address and key. Frequency hands those over only to add-ons that declare this capability; nothing changes for others.

**Where the phone server is.** Frequency calls

| Route | Body | Answer |
| --- | --- | --- |
| `POST /v1/remote/phone` | `{"url": "http://127.0.0.1:47800", "key": "<phone key>"}`, or `{"url": null, "key": null}` while the phone server is off | `{"ok": true}` |

- right after the add-on reports ready (so an add-on that starts before the phone server, or while it is off, gets nulls first),
- whenever the user turns "Listen on your phone" on or off, and when **New link** replaces the key.

The URL is always the loopback address. The add-on sends requests there with the key as the cookie `frequency_key=<key>` (the same cookie a phone browser gets after `/?k=`), and should only forward the routes it needs (`/api/library`, `/media/<id>`, `/art/<id>`, `/api/send`, and `/addon/<id>/v1/link/media/<item id>` for link-player items), never a `?k=` from outside. A failed call is noted in the add-on's log; the next change sends the current state again. `addons_call` refuses this route: only Frequency itself sends it. The key is the same one the QR code carries; an add-on must not show it, log it or send it anywhere else.

**Pairing code.** If the add-on answers `GET /v1/remote/pairing` with

```json
{ "uri": "frequency-remote://pair?…", "name": "Frequency on DESKTOP-1", "online": true, "phoneServer": true,
  "phones": [ { "id": "a1b2c3d4e5", "client": "Frequency Android 0.1.0", "path": "direct", "rttMs": 42 } ] }
```

Settings › Listen on your phone shows `uri` as a second QR code, titled with the add-on's name, while the phone server is on and the built-in *Phone app (anywhere)* is off, refreshed every 4 seconds with the connected phones and whether each one is connected directly or through a relay (`path`: `direct`, `relay` or `none`). `POST /v1/remote/pairing/renew` (same answer) is the card's **New pairing code** button: the add-on replaces its pairing secret, so paired phones have to scan again. What the code contains and how phones prove it is up to the add-on.

**Windows Firewall.** Direct peer-to-peer connections arrive as inbound UDP, which Windows Firewall drops for a program without a rule, so phones would only ever get the (slower) relay. The built-in feature has its own rule (*Frequency phone app*, for Frequency's own program, asked for the first time the feature is switched on). When a `remote-access` add-on is installed or updated, Frequency checks for an enabled inbound allow rule covering the add-on's program and, if there is none, asks Windows once for one (a UAC prompt): rule *Frequency add-on: &lt;id&gt;*, inbound, UDP, that program only, all profiles. If the user declines, the add-on's card says direct connections are blocked and offers **Allow in Windows Firewall**, which asks again (`addons_firewall_status` / `addons_firewall_allow`, only for add-ons with this capability). The rule is tied to the program's path, which stays the same across updates. Removing the add-on leaves it in place; it then matches no program.

## How Frequency reaches an add-on

```
React UI ──invoke("addons_call")──────────▶ host ──HTTP + token──▶ add-on (127.0.0.1:<port>)
<audio src="http://addon.localhost/<id>/v1/…">  ─▶ addon:// protocol ─▶ (same proxy)
phone  GET /addon/<id>/v1/…  (phone key)   ─▶ phone server ───────▶ (same proxy)
```

- **`addon://` protocol.** On Windows the webview URL is `http://addon.localhost/<id>/v1/<path>` (elsewhere `addon://localhost/<id>/v1/<path>`). Only `GET`/`HEAD`, only paths under `/v1/`, no `..`. One response carries at most **4 MB**: a longer answer is cut and returned as `206 Partial Content` with a matching `Content-Range` (a `200` with a known length becomes `206 bytes 0-4194303/<length>`), the same way Tauri's own asset protocol serves files, so `<audio>`/`<video>` elements simply request the next range. Answers that can't be cut (neither `206` nor `Accept-Ranges: bytes`, or without a `Content-Length`) are passed on whole, buffered up to 32 MB; larger ones fail with `502`, so media must declare its length and accept ranges. Responses carry `Content-Security-Policy: sandbox` and `nosniff`.
- **Phone server.** When "Listen on your phone" is on, `GET /addon/<id>/v1/<path>` on the phone server is proxied the same way (shared code), behind the phone's own key/cookie. The phone key is never forwarded to the add-on.
- The add-on's port and token never reach the webview or the phone.

## Security model

- **Add-ons are trusted code.** An add-on is a native program running as the user, with the same rights as Frequency. Frequency does not sandbox it. That is why installing always goes through a confirmation sheet with an explicit warning, and why add-ons can only be installed by the user picking a file.
- **Localhost only.** Add-ons must bind `127.0.0.1`, never `0.0.0.0`. Frequency only ever connects to `127.0.0.1`.
- **Per-start token.** A fresh 256-bit token is generated for every start and passed only in the add-on's environment. Other local programs and web pages can find the port but can't use the API without the token. Add-ons must check it on every request.
- **No path escapes.** Manifest entry paths, package entries and proxied paths are validated; the UI can only reach routes under `/v1/`.
- **Job object.** On Windows every add-on process is placed in a job object created with `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`. If Frequency exits in any way, including a crash or being ended in Task Manager, Windows ends the add-ons and every process they started. (A process an add-on starts in the first instant after it was spawned, before it was added to the job, could escape; add-ons should not start helpers before printing their ready line.) Turning an add-on off, updating or removing it ends only its main process (after `POST /v1/shutdown`); helper processes it started run on until they exit or Frequency quits, so an add-on should end its helpers when it is asked to shut down.
- **Crash loops are capped** by the restart policy above.
- **The phone key goes only to `remote-access` add-ons**, on `127.0.0.1`, through `POST /v1/remote/phone`. Installing such an add-on means trusting it with the library the phone server exposes; the capability is named on the install sheet.

## Building and packing the example

Requirements: Rust (stable) and PowerShell.

```powershell
powershell -ExecutionPolicy Bypass -File addons/hello/pack.ps1
```

This builds `addons/hello` in release mode (it is its own Cargo project, not part of the app's build) and writes `addons/hello/dist/hello-1.0.0.zip` with `manifest.json` and `hello.exe` at the root. Install that file from Settings → Add-ons. The card then shows "Hello from an add-on!"; change the settings with the gear button and the message follows.

To try the media proxy from the webview's developer tools:

```js
const r = await fetch("http://addon.localhost/hello/v1/hello.txt", { headers: { Range: "bytes=0-99" } });
r.status; // 206
```

To run the example without Frequency, set `FREQUENCY_ADDON_TOKEN` to any string of 32+ characters, start `hello.exe`, read the port from its first line and call it with `curl -H "Authorization: Bearer <token>" http://127.0.0.1:<port>/v1/hello`. Or let the checker do all of that: `node scripts/check-addon.mjs addons/hello/dist/hello-1.0.0.zip --run`.

## Versioning rules

- **`manifest`** (file format) and **`api`** (protocol) are integers and change only for breaking changes. A Frequency build lists the versions it supports; packages with others are refused with a message saying which side to update. When protocol 2 exists, Frequency will keep speaking 1 for at least one release.
- Within a protocol version, Frequency may add optional manifest fields, environment variables, capabilities and routes. Add-ons must ignore what they don't know (unknown JSON fields, extra environment variables). Frequency likewise ignores unknown manifest fields and unknown capabilities.
- An add-on that needs a feature of a newer Frequency sets **`minFrequency`**.
- The add-on's own **`version`** is semver. Installing a package with the same `id` replaces the installed version (also a downgrade); the confirmation sheet shows which version it replaces.
