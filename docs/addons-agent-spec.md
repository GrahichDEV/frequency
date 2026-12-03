# Frequency add-on spec for coding agents

Normative contract for building a Frequency add-on. Written so you can build a working add-on from this file alone.

| | |
| --- | --- |
| Covers | Manifest format `1`, protocol (`api`) `1`, Frequency 0.5.0 to 0.6.0 |
| Source of truth | `src-tauri/src/addons/` in [GrahichDEV/frequency](https://github.com/GrahichDEV/frequency). If this file and the code disagree, the code wins. |
| Human guide | [creating-addons.md](creating-addons.md) |
| Full reference | [addons.md](addons.md) |
| Self-check tool | [`scripts/check-addon.mjs`](../scripts/check-addon.mjs) (Node 18+, no dependencies) |

Keywords: **MUST**, **MUST NOT**, **SHOULD** as in RFC 2119.

## 0. Build recipe

1. Pick an `id` (§2.2) and the capability to implement (§2.7).
2. Write `manifest.json` (§2.2).
3. Write a program that: reads the environment (§2.3); binds `127.0.0.1:0`; prints the ready line (§2.4); serves the required routes (§2.6) and the capability routes (§2.7); checks the token on every request (§2.5).
4. Build a Windows x64 `.exe`. The manifest `entry` MUST point at it.
5. Zip `manifest.json` and the program **at the zip root** (§2.8).
6. Run the definition-of-done tests (§4). Fix until all pass.

Start from the reference implementation in §6 unless you have a reason not to.

## 1. Terms

| Term | Meaning |
| --- | --- |
| Frequency | The host app (Tauri 2, Rust, Windows). |
| Add-on | Your program plus `manifest.json`, shipped as a `.zip`. |
| Host | Frequency's add-on code: installs, starts, calls and stops add-ons. |
| Install folder | `%APPDATA%\com.grabbit.desktop\addons\<id>\`. The unpacked zip. Read-only for you. |
| Data folder | `%APPDATA%\com.grabbit.desktop\addons-data\<id>\`. Yours. Passed as `FREQUENCY_ADDON_DATA`. |
| Capability | A named feature Frequency's UI looks for: `example`, `link-player`, `remote-access`. |
| Token | Per-start secret in `FREQUENCY_ADDON_TOKEN`. |

## 2. Contract

### 2.1 What runs

| Item | Value |
| --- | --- |
| Platform key read by Frequency on Windows x64 | `windows-x86_64` (others: `windows-aarch64`, `macos-x86_64`, `macos-aarch64`, `linux-x86_64`, `linux-aarch64`) |
| How it starts | Program path from `entry`, **no arguments**, not through a shell, no `PATH` lookup for a runtime |
| Working directory | The install folder |
| stdin | Closed (null) |
| stdout | Piped. First non-blank line = ready line. Later lines go to the log. |
| stderr | Piped. Last 40 lines kept (each cut to 500 characters); last 12 shown on the card when the add-on failed. |
| Console window | None (`CREATE_NO_WINDOW`) |
| Process containment | A Windows job object with kill-on-close. Ends with Frequency, including child processes. |
| Environment | Frequency's own environment plus §2.3 |

### 2.2 Manifest (`manifest.json`, at the zip root, at most 256 KB, UTF-8 JSON)

Example:

```json
{
  "manifest": 1,
  "id": "greeter",
  "name": "Greeter",
  "version": "1.0.0",
  "author": "Your Name",
  "description": "Shows a greeting in Settings. A starting point for your own add-on.",
  "homepage": "https://example.org/greeter",
  "minFrequency": "0.5.0",
  "api": 1,
  "entry": { "windows-x86_64": "greeter.exe" },
  "capabilities": ["example"],
  "settings": [
    { "key": "greeting", "type": "string", "label": "Greeting", "hint": "The first word of the message.", "default": "Hello" },
    { "key": "shout", "type": "bool", "label": "Shout", "default": false }
  ]
}
```

Field rules (from `manifest.rs`; checks run in this order; the first failure refuses the package):

| Field | Type | Required | Rule |
| --- | --- | --- | --- |
| `manifest` | integer | yes | MUST be `1`. |
| `id` | string | yes | Regex `^[a-z0-9][a-z0-9-]{2,39}$` (3 to 40 characters). |
| `name` | string | yes | Trimmed, 1 to 60 characters (Unicode scalar values), no control characters. |
| `version` | string | yes | Trimmed, at most 64 characters, strict SemVer 2.0.0: `MAJOR.MINOR.PATCH[-pre][+build]`, no `v` prefix, no leading zeros. |
| `author` | string or null | no | Trimmed, at most 80 characters, no control characters. |
| `description` | string or null | no | Trimmed, at most 400 characters, no control characters. |
| `homepage` | string or null | no | Empty means none. Else starts with `https://` or `http://`, at most 300 bytes, no whitespace or control characters. |
| `minFrequency` | string or null | no | Empty means none. Strict SemVer. Refused when Frequency's `MAJOR.MINOR.PATCH` (pre-release tag dropped) is lower. |
| `api` | integer | yes | MUST be `1`. |
| `entry` | object, string to string | yes | At least one key. Each key at most 40 bytes. Each value: a relative path, 1 to 260 bytes, `/` or `\` separators, no `:`, no NUL, no leading `/` or `\`, no empty, `.` or `..` segment. MUST contain `windows-x86_64` for Windows x64 users. |
| `capabilities` | array of strings | no | Known: `example`, `link-player`, `remote-access`. Unknown names are dropped with a warning, not an error. Duplicates are merged. |
| `settings` | array of objects | no | At most 50 entries. See below. |
| other fields | any | no | Ignored. |

Wrong JSON types (for example `"manifest": "1"`, `"capabilities": null`, a setting without `label`) refuse the package with "The add-on's manifest.json is not valid: …".

Setting rules:

| Key | Type | Required | Rule |
| --- | --- | --- | --- |
| `key` | string | yes | Regex `^[A-Za-z0-9_.-]{1,40}$`, unique within the manifest. |
| `type` | string | yes | `string`, `bool` or `choice`. |
| `label` | string | yes | Trimmed, 1 to 80 characters, no control characters. |
| `hint` | string or null | no | Trimmed, at most 200 characters. Empty means none. |
| `default` | any | no | MUST match the type. Missing or null: `""` (string), `false` (bool), first option's `value` (choice). A string default is at most 2000 bytes of UTF-8. A choice default MUST be one of the option values. |
| `options` | array of `{"value": string, "label": string}` | `choice` only | 1 to 50 entries. `value` non-empty, at most 100 bytes, unique. `label` trimmed, 1 to 80 characters. Ignored for `string` and `bool`. |

JSON Schema (draft 2020-12). It covers types, required fields, patterns and most limits. It can't express trimming, the byte limits, the control-character rule or the "default matches type" rule above; `check-addon.mjs` checks those.

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "Frequency add-on manifest, format 1",
  "type": "object",
  "required": ["manifest", "id", "name", "version", "api", "entry"],
  "properties": {
    "manifest": { "const": 1 },
    "id": { "type": "string", "pattern": "^[a-z0-9][a-z0-9-]{2,39}$" },
    "name": { "type": "string", "minLength": 1, "maxLength": 60 },
    "version": { "type": "string", "maxLength": 64, "pattern": "^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-((?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$" },
    "author": { "type": ["string", "null"], "maxLength": 80 },
    "description": { "type": ["string", "null"], "maxLength": 400 },
    "homepage": { "type": ["string", "null"], "maxLength": 300, "pattern": "^(https?://\\S*)?$" },
    "minFrequency": { "type": ["string", "null"], "pattern": "^$|^(0|[1-9]\\d*)\\.(0|[1-9]\\d*)\\.(0|[1-9]\\d*)(?:-((?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\\+([0-9a-zA-Z-]+(?:\\.[0-9a-zA-Z-]+)*))?$" },
    "api": { "const": 1 },
    "entry": {
      "type": "object",
      "minProperties": 1,
      "propertyNames": { "maxLength": 40 },
      "additionalProperties": {
        "type": "string",
        "minLength": 1,
        "maxLength": 260,
        "pattern": "^(?![/\\\\])(?!.*(^|[/\\\\])\\.{1,2}([/\\\\]|$))(?!.*[/\\\\]{2})(?!.*[/\\\\]$)[^:\\u0000]+$"
      }
    },
    "capabilities": { "type": "array", "items": { "type": "string" } },
    "settings": { "type": "array", "maxItems": 50, "items": { "$ref": "#/$defs/setting" } }
  },
  "$defs": {
    "setting": {
      "type": "object",
      "required": ["key", "type", "label"],
      "properties": {
        "key": { "type": "string", "pattern": "^[A-Za-z0-9_.-]{1,40}$" },
        "type": { "enum": ["string", "bool", "choice"] },
        "label": { "type": "string", "minLength": 1, "maxLength": 80 },
        "hint": { "type": ["string", "null"], "maxLength": 200 },
        "default": {},
        "options": {
          "type": "array",
          "items": {
            "type": "object",
            "required": ["value", "label"],
            "properties": {
              "value": { "type": "string", "minLength": 1, "maxLength": 100 },
              "label": { "type": "string", "minLength": 1, "maxLength": 80 }
            }
          }
        }
      },
      "allOf": [
        { "if": { "properties": { "type": { "const": "string" } } },
          "then": { "properties": { "default": { "type": ["string", "null"] } } } },
        { "if": { "properties": { "type": { "const": "bool" } } },
          "then": { "properties": { "default": { "type": ["boolean", "null"] } } } },
        { "if": { "properties": { "type": { "const": "choice" } } },
          "then": { "required": ["options"],
                    "properties": { "options": { "minItems": 1, "maxItems": 50 }, "default": { "type": ["string", "null"] } } } }
      ]
    }
  }
}
```

### 2.3 Environment variables

| Variable | Always set | Format | Use |
| --- | --- | --- | --- |
| `FREQUENCY_ADDON_TOKEN` | yes | 43 characters, base64url without padding (32 random bytes). New on every start. | Expected value of `Authorization` is `Bearer ` + this. |
| `FREQUENCY_ADDON_ID` | yes | The manifest `id` | |
| `FREQUENCY_ADDON_DATA` | yes | Absolute path, folder exists | Your writable folder. Kept across updates. |
| `FREQUENCY_ADDON_SETTINGS` | yes | JSON object: every declared setting key with its value (`{}` without settings) | Initial settings. |
| `FREQUENCY_ADDON_API` | yes | `"1"` | Protocol version Frequency expects. |
| `FREQUENCY_LIBRARY_DIR` | yes | Absolute path | The user's library folder. A change restarts the add-on. |
| `FREQUENCY_VERSION` | yes | SemVer, e.g. `0.6.0` | |
| `FREQUENCY_YTDLP` | no | Absolute path | Frequency's `yt-dlp`. Unset when none is installed. |
| `FREQUENCY_FFMPEG` | no | Absolute path | The `ffmpeg` Frequency uses. Unset when none was found. |

Unknown extra variables MUST be ignored.

### 2.4 Start, ready line, stop

**Ready line.** After binding, print exactly one line to stdout, then flush:

```
{"ready":true,"port":<1..65535>,"api":1}
```

| Rule | Value |
| --- | --- |
| Deadline | 10 seconds from process start |
| Lines before it | Only blank lines (skipped). Any other first line fails the start. |
| Parsing | The line is trimmed and parsed as JSON. Key order and extra keys don't matter. `ready` MUST be `true` (boolean). `port` MUST be an integer 1 to 65535. `api` MUST equal the manifest's `api`. |
| After it | stdout lines go to the log. Nothing else is read from stdout. |

Start failure messages (shown on the card):

| Message | Trigger |
| --- | --- |
| `The add-on didn't report that it was ready within 10 seconds.` | No non-blank line in 10 s |
| `The add-on stopped right after starting.` | stdout closed (process exited) before a line |
| `The add-on printed something other than its ready line.` | Line is not JSON |
| `The add-on's first line didn't say it was ready.` | `ready` is not `true` |
| `The add-on reported a different protocol version than its manifest (1).` | `api` mismatch |
| `The add-on's ready line has no valid port.` | `port` missing or out of range |

**Stop.** Triggers: the user turns it off, removes or updates it, the library folder changes (then it starts again), Frequency quits. Sequence: `POST /v1/shutdown` (0.8 s timeout), then wait; if the process still runs 2 seconds later, it is killed (`TerminateProcess`, main process only).

**Unexpected exit while running.** Restart after 1 second, at most 3 restarts within 5 minutes; the 4th exit marks the add-on failed ("Stopped unexpectedly 4 times within 5 minutes, so Frequency gave up. Turn it off and on to try again."). A restart that fails to get ready marks it failed at once. Off and on resets the count.

### 2.5 HTTP rules

| Rule | Value |
| --- | --- |
| Transport | HTTP/1.1, plain, on `127.0.0.1:<port>` |
| Auth | Every request from Frequency carries `Authorization: Bearer <FREQUENCY_ADDON_TOKEN>`. Any request without exactly that value MUST get `401`. Compare in constant time. Applies to every route, `/v1/health` included. |
| Paths | All routes are under `/v1/`. Paths Frequency sends: at most 2048 characters, printable ASCII only, no `..` or `//` before `?`, no `\` or `#`. |
| Request bodies | JSON, `Content-Type: application/json`, only on non-`GET` calls that have a body. |
| Success | 2xx. JSON calls: body MUST be JSON or empty (empty counts as `null`), at most 8 MB. |
| Errors | Non-2xx with `{"error": "<one sentence for the user>"}`. Frequency shows the sentence as is. Without it: the first 300 characters of the body, or `The add-on answered with HTTP <status>.` |
| Redirects | Not followed. Don't send them. |
| Timeouts (Frequency side) | Connect 3 s. UI JSON calls 120 s. `/v1/settings` 10 s. `/v1/shutdown` 0.8 s. `/v1/remote/phone` 5 s. Media 120 s per request. Phone library listing `GET /v1/link/items` 5 s. |
| Unknown routes | SHOULD answer `404` with an error body. |
| Concurrency | Frequency may send requests in parallel (UI, media, phone). Serve them concurrently. |

Media (any `GET` route reached through `http://addon.localhost/<id>/v1/...` in the webview or `/addon/<id>/v1/...` on the phone server):

| Rule | Value |
| --- | --- |
| Methods | `GET` (and `HEAD` from the webview, sent to you as `GET`) |
| Range | A `Range` header matching `bytes=[0-9, -]*` (at most 200 characters) is forwarded unchanged. Answer single ranges with `206`, `Content-Range: bytes a-b/total`, `Content-Length`, `Accept-Ranges: bytes`. |
| Full answers | `200` with `Content-Length`. Add `Accept-Ranges: bytes` when you support ranges. |
| Size | Frequency passes at most 4 MB per response when the answer is ranged (`206`, or `Accept-Ranges: bytes`) and sized; longer ones are cut and turned into `206`. Answers that are not ranged or have no `Content-Length` are buffered up to 32 MB; larger ones fail with `502`. |
| Headers passed back | Status, `Content-Type`, `Content-Range` (on 206/416), `Accept-Ranges`, `ETag`, `Last-Modified`. Nothing else. |

### 2.6 Required routes

| Route | Request | Success | Notes |
| --- | --- | --- | --- |
| `GET /v1/health` | none | `200 {"ok": true, "version": "<manifest version>"}` | Frequency 0.6.0 doesn't call it; tools and future versions do. |
| `POST /v1/settings` | The full settings object, e.g. `{"greeting": "Hi", "shout": true}` | `200 {"ok": true}` after applying | Sent on every change while running. Values are already checked against the schema. Non-2xx: the user sees "Saved, but the add-on didn't take the new settings: <error>". |
| `POST /v1/shutdown` | none | `200 {"ok": true}`, then exit | Exit within 2 s or be killed. |

The UI can't call `/v1/settings`, `/v1/shutdown` or `/v1/remote/phone` through its generic channel; only the host sends them.

### 2.7 Capabilities

Frequency uses a capability only while the add-on is enabled and running. If several running add-ons offer the same capability, the desktop UI uses the first one in id order; the phone page lists the items of every running `link-player`.

#### `example` (since 0.5.0)

| Route | Request | Success |
| --- | --- | --- |
| `GET /v1/hello` | none | `200 {"message": "<text>"}` |

Shown on the add-on's card while running; fetched again after each settings change.

#### `link-player` (since 0.5.0)

Item object:

| Field | Type | Rule |
| --- | --- | --- |
| `id` | string | Regex `^[A-Za-z0-9_-]{1,64}$`. Stable for the same canonical link. |
| `url` | string | Canonical page or file link. Used for "Open source link" and "Keep offline". |
| `title` | string | |
| `channel` | string or null | |
| `thumbnail` | string or null | `https://` link or `null` (the phone drops other schemes). |
| `duration` | number or null | Seconds. |
| `addedAt` | integer | Milliseconds since the epoch. Library sort key. |
| `available` | boolean | `false` greys it out; the phone omits it. |
| `note` | string or null | One sentence when `available` is `false`, else `null`. |

Routes:

| Route | Request | Success | Errors |
| --- | --- | --- | --- |
| `POST /v1/link/resolve` | `{"url": string}` | `200 {"item": Item}`; nothing saved | 4xx + error for links you can't handle. Not called by Frequency 0.6.0; implement anyway. |
| `GET /v1/link/items` | none | `200 {"items": [Item, …]}` | |
| `POST /v1/link/items` | `{"url": string, "title"?: string, "channel"?: string\|null, "thumbnail"?: string\|null, "duration"?: number\|null}` | `200 {"item": Item}` | Idempotent by canonical link. With `title` given you MAY save the given details and resolve on first play. Unplayable: save with `available: false` + `note`, or 4xx + error. |
| `DELETE /v1/link/items/{id}` | none | `204` | `404` for an unknown id |
| `GET /v1/link/media/{id}` | optional `Range` | `206`/`200` media per §2.5. Total length MUST be known. | `410` + error when the item turned out unplayable (and mark it `available: false`). |
| `POST /v1/link/prefetch/{id}` | none; optional query `force=1` | `204` | `force=1`: drop cached media addresses and resolve again. |

Storage: keep the list in `<FREQUENCY_LIBRARY_DIR>/<id>.json` (e.g. `{"version": 1, "items": [...]}`), written atomically (temp file + rename). Links and details only; never media or media addresses.

Optional setting: a `choice` with key `quality` is also shown in Frequency's title bar while Stream is on.

Frequency stores items in playlists as `addon:<add-on id>:<item id>`. The phone plays them through `/addon/<add-on id>/v1/link/media/<item id>`.

#### `remote-access` (since 0.6.0, experimental)

Since 0.7.0 Frequency has this built in for its own phone app (*Phone app (anywhere)*, `src-tauri/src/phone/remote/`). Use the capability only for an alternative way in (another tunnel, VPN or relay). Do NOT use the id `remote`: that is the retired first-party add-on, which 0.7.0+ never starts. While the built-in feature is on, Settings shows its pairing code instead of the add-on's, plus a note that the add-on runs too; the add-on itself keeps running and receiving `POST /v1/remote/phone`.

| Route | Called by | Request | Success |
| --- | --- | --- | --- |
| `POST /v1/remote/phone` | Host only: after the ready line; when "Listen on your phone" is turned on or off; on a new phone key | `{"url": "http://127.0.0.1:<port>", "key": "<phone key>"}` or `{"url": null, "key": null}` | `200 {"ok": true}` |
| `GET /v1/remote/pairing` | Settings, every 4 s while "Listen on your phone" is on, the built-in "Phone app (anywhere)" is off and the Settings page is open | none | `200 Pairing` (optional route; without it the card shows the error) |
| `POST /v1/remote/pairing/renew` | The *New pairing code* button | none | `200 Pairing` with a new secret |

Pairing object: `{"uri": string, "name": string, "online": boolean, "phoneServer": boolean, "phones": [{"id": string, "client": string, "path": "direct"|"relay"|"none", "rttMs": number|null}]}`. `uri` is drawn as a QR code.

Forwarding rules: send requests to `url` with the header `Cookie: frequency_key=<key>`. Forward only the phone routes you need: `GET /api/library`, `GET /api/capabilities`, `GET /api/sends`, `POST /api/send`, `GET /media/<32 hex>`, `GET /art/<32 hex>`, `GET /addon/<id>/v1/link/media/<item id>`. Pass `Range` through for media. Never forward a `k=` query from outside. Never show, log or send the key anywhere else.

Windows Firewall: on install or update Frequency asks once (UAC) for an inbound UDP allow rule named `Frequency add-on: <id>` for the entry program's path. Keep the entry path stable across versions.

### 2.8 Package (`.zip`)

| Rule | Value |
| --- | --- |
| `manifest.json` | At the zip root, exactly that name, at most 256 KB uncompressed |
| Program | The `entry` path for the user's platform MUST exist as a zip entry. Matching is exact and case-sensitive after `\` → `/`. |
| Zip size | At most 200 MB |
| Entries | At most 2000 (files and folders) |
| Unpacked size | At most 1 GB |
| Entry names | After `\` → `/` and dropping one trailing `/`: relative, 1 to 260 bytes, no `:` or NUL, no leading `/`, no empty, `.` or `..` segment; no segment ending in `.` or space; no control characters or `< > " \| ? *`; no segment whose part before the first `.` is `CON`, `PRN`, `AUX`, `NUL`, `COM1`–`COM9` or `LPT1`–`LPT9` (any case) |
| Links | No symbolic links |
| Duplicates | No two files with the same name, compared case-insensitively (Windows) |
| Compression | Stored or Deflate |
| Result | Any violation refuses the whole package; nothing is installed. |

## 3. Invariants

- The add-on MUST bind `127.0.0.1` only, on port `0` (OS-assigned).
- The add-on MUST NOT bind `0.0.0.0`, `::` or a LAN address for its control API.
- The add-on MUST print the ready line as its first non-blank stdout line within 10 s and flush it.
- The add-on MUST NOT print anything else to stdout before the ready line.
- The add-on MUST print `"api": 1` in the ready line, equal to the manifest's `api`.
- The add-on MUST answer `401` to every request whose `Authorization` header is not exactly `Bearer <FREQUENCY_ADDON_TOKEN>`.
- The add-on MUST compare the token in constant time.
- The add-on MUST NOT log, print, store or send the token.
- The add-on MUST implement `GET /v1/health`, `POST /v1/settings` and `POST /v1/shutdown`.
- The add-on MUST exit within 2 s of answering `POST /v1/shutdown`, and SHOULD end any helper processes it started.
- The add-on MUST answer errors with a non-2xx status and `{"error": "<sentence>"}`.
- The add-on MUST accept the full settings object in `POST /v1/settings` and in `FREQUENCY_ADDON_SETTINGS`, and MUST ignore keys it doesn't know.
- The add-on MUST ignore unknown JSON fields and unknown environment variables.
- The add-on MUST write only to `FREQUENCY_ADDON_DATA` (and, for `link-player`, `<FREQUENCY_LIBRARY_DIR>/<id>.json`).
- The add-on MUST NOT write into its install folder.
- The add-on MUST NOT start helper processes before printing the ready line.
- The add-on MUST handle `FREQUENCY_YTDLP` and `FREQUENCY_FFMPEG` being unset.
- The add-on MUST NOT download and execute code at run time.
- A `remote-access` add-on MUST NOT log, show or send the phone key anywhere but the loopback `url` it was given.
- `/v1/health` MUST report the same `version` as the manifest.
- The manifest `id` MUST NOT change between versions of the same add-on.
- `minFrequency` MUST be at least `0.5.0`, and at least `0.6.0` with `remote-access`.
- The zip MUST have `manifest.json` and the entry program at the paths the manifest says, relative to the zip root.
- Media routes MUST send `Content-Length` and SHOULD support single byte ranges.

## 4. Definition of done

Run these yourself. All MUST pass.

### 4.1 Automated (preferred)

```powershell
node scripts/check-addon.mjs dist\<id>-<version>.zip --run
```

Expected last line: `RUN OK: every protocol check passed.` Exit code `0`. It checks the package rules (§2.2, §2.8) and then, with `--run`: ready line (T1), 401 without/with a wrong token (T2, T3), 401 error body, health (T4), settings (T5), 404 for an unknown route, `example` → `/v1/hello` (T6), `link-player` → `/v1/link/items` shape, `remote-access` → `/v1/remote/phone` and `/v1/remote/pairing`, not reachable on a LAN address (T8), shutdown and exit within 2 s (T7). Use `--json` for machine-readable static results. Exit codes: `0` pass, `1` refused or a check failed, `2` usage error.

When the Frequency source is available, also run the host's own install checks:

```powershell
cd src-tauri
$env:FREQUENCY_CHECK_ADDON = (Resolve-Path ..\path\to\<id>-<version>.zip).Path
cargo test --lib check_addon_package -- --ignored --nocapture   # prints "OK: ..." or panics with "REFUSED: ..."
```

### 4.2 Manual (no Node)

Unpack the zip into an empty folder, `cd` into it, then run this PowerShell script (works in Windows PowerShell 5.1 and PowerShell 7). It throws at the first failure and prints `ALL PASS` at the end.

```powershell
# Protocol smoke test for a Frequency add-on. Run it in the folder that holds
# manifest.json and the program (an unpacked package). Throws on the first failure.
$ErrorActionPreference = 'Stop'
$manifest = Get-Content -Raw manifest.json | ConvertFrom-Json
$exe = Join-Path (Get-Location) $manifest.entry.'windows-x86_64'
$tmp = Join-Path $env:TEMP "addon-smoke-$($manifest.id)"
New-Item -ItemType Directory -Force "$tmp\data", "$tmp\library" | Out-Null
Remove-Item "$tmp\stdout.txt", "$tmp\stderr.txt" -ErrorAction SilentlyContinue

# Defaults of every declared setting, as Frequency computes them.
$settings = [ordered]@{}
foreach ($s in @($manifest.settings)) {
  if ($null -eq $s) { continue }
  $default = $s.default
  if ($null -eq $default) { $default = switch ($s.type) { 'string' { '' } 'bool' { $false } 'choice' { $s.options[0].value } } }
  $settings[$s.key] = $default
}
$token = -join ((1..43) | ForEach-Object { [char[]]'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_' | Get-Random })
$env:FREQUENCY_ADDON_TOKEN    = $token
$env:FREQUENCY_ADDON_ID       = $manifest.id
$env:FREQUENCY_ADDON_DATA     = "$tmp\data"
$env:FREQUENCY_LIBRARY_DIR    = "$tmp\library"
$env:FREQUENCY_ADDON_SETTINGS = ConvertTo-Json $settings -Compress
$env:FREQUENCY_ADDON_API      = "$($manifest.api)"
$env:FREQUENCY_VERSION        = '0.6.0'

$p = Start-Process -FilePath $exe -WorkingDirectory (Get-Location) -PassThru -NoNewWindow `
  -RedirectStandardOutput "$tmp\stdout.txt" -RedirectStandardError "$tmp\stderr.txt"
try {
  # T1: one JSON ready line within 10 seconds.
  $deadline = (Get-Date).AddSeconds(10)
  $line = $null
  while (-not $line -and (Get-Date) -lt $deadline -and -not $p.HasExited) {
    Start-Sleep -Milliseconds 100
    $line = Get-Content "$tmp\stdout.txt" -ErrorAction SilentlyContinue | Where-Object { $_.Trim() } | Select-Object -First 1
  }
  if (-not $line) { throw "T1 FAIL: no ready line within 10 s (exited: $($p.HasExited))" }
  $ready = $line | ConvertFrom-Json
  if ($ready.ready -ne $true -or $ready.api -ne $manifest.api -or $ready.port -lt 1 -or $ready.port -gt 65535) { throw "T1 FAIL: bad ready line: $line" }
  "T1 pass: $line"
  $base = "http://127.0.0.1:$($ready.port)"
  $headers = @{ Authorization = "Bearer $token" }

  # T2, T3: 401 without a token and with a wrong one.
  $code = curl.exe -s -o NUL -w '%{http_code}' "$base/v1/health"
  if ($code -ne '401') { throw "T2 FAIL: no token gave $code" }
  $code = curl.exe -s -o NUL -w '%{http_code}' -H "Authorization: Bearer wrong$token" "$base/v1/health"
  if ($code -ne '401') { throw "T3 FAIL: wrong token gave $code" }
  "T2, T3 pass: 401 without or with a wrong token"

  # T4: health.
  $health = Invoke-RestMethod "$base/v1/health" -Headers $headers
  if ($health.ok -ne $true -or $health.version -ne $manifest.version) { throw "T4 FAIL: $(ConvertTo-Json $health -Compress)" }
  "T4 pass: health $(ConvertTo-Json $health -Compress)"

  # T5: settings, the full object.
  $answer = Invoke-RestMethod "$base/v1/settings" -Method Post -Headers $headers -ContentType 'application/json' -Body $env:FREQUENCY_ADDON_SETTINGS
  "T5 pass: settings $(ConvertTo-Json $answer -Compress)"

  # T6: capability "example".
  if (@($manifest.capabilities) -contains 'example') {
    $hello = Invoke-RestMethod "$base/v1/hello" -Headers $headers
    if ($hello.message -isnot [string]) { throw 'T6 FAIL: /v1/hello has no message' }
    "T6 pass: hello `"$($hello.message)`""
  }

  # T7: shutdown, exit within 2 seconds.
  Invoke-RestMethod "$base/v1/shutdown" -Method Post -Headers $headers | Out-Null
  if (-not $p.WaitForExit(2000)) { throw 'T7 FAIL: still running 2 s after /v1/shutdown' }
  'T7 pass: exited after /v1/shutdown'
  'ALL PASS'
} finally {
  if (-not $p.HasExited) { Stop-Process -Id $p.Id -Force }
  Get-Content "$tmp\stderr.txt" -ErrorAction SilentlyContinue | Select-Object -Last 12
}
```

Then check by hand:

| # | Test | Pass when |
| --- | --- | --- |
| T8 | Bound to loopback only | While it runs, `netstat -ano` lists its port only as `127.0.0.1:<port>`, never `0.0.0.0:<port>` or `[::]:<port>` |
| T9 | Ready line flushed when stdout is not a console | T1 passes (Start-Process redirects stdout to a file, which buffers like Frequency's pipe) |
| T10 | Package valid | `check-addon.mjs <zip>` prints `OK:` (or the Rust check prints `OK:`) |
| T11 | Capability routes | Every route in §2.7 for each declared capability returns the documented shape |
| T12 | Restart-safe | Start, stop, start again with a new token: works, old token gets `401` |

## 5. Common mistakes

| Symptom | Cause | Fix |
| --- | --- | --- |
| "This .zip is not an add-on: manifest.json is missing at its root." | Zipped the folder, not its contents | `Compress-Archive -Path stage\* ...` |
| "The add-on's program “x.exe” is missing from the package." | `entry` spelling or case differs from the zip entry; or entry in a subfolder not packed | Make `entry` match the zip path exactly |
| "… doesn't include a version for this PC (windows-x86_64)." | No `windows-x86_64` key in `entry` | Add it |
| "“My-Addon” is not a valid add-on id …" | Uppercase, underscore, too short | `^[a-z0-9][a-z0-9-]{2,39}$` |
| "“v1.0.0” is not a version like 1.0.0." | `v` prefix, two-part version, leading zeros | `1.0.0` |
| "The default of “X” doesn't match its type." | `"default": "false"` for a bool, a choice default not among options | Use the right JSON type / an option value |
| "The add-on's manifest.json is not valid: …" | Wrong JSON type, missing `label`/`type`/`key`, trailing comma | Fix the JSON |
| Unknown capability warning on the card | Typo, or a capability newer than the user's Frequency | Spell it right; set `minFrequency` |
| "The add-on didn't report that it was ready within 10 seconds." | stdout buffered (Python, C stdio), slow init before the ready line | Flush; print the ready line first |
| "The add-on printed something other than its ready line." | A log line or banner on stdout | Log to stderr |
| "The add-on stopped right after starting." | Crash on start: missing DLL, missing env var handling, port bind error | Read the stderr tail on the card; run §4 outside Frequency |
| "The add-on reported a different protocol version …" | `"api"` missing or a string (`"1"`) in the ready line | Integer `1` |
| Card shows "Saved, but the add-on didn't take the new settings" | `/v1/settings` answered non-2xx, non-JSON, or took > 10 s | Answer `{"ok": true}` quickly |
| "The add-on answered with something that isn't JSON." | A JSON route answered text/HTML with 2xx | Always JSON |
| Media plays a few seconds then stops, or `502` | No `Content-Length`, or unsized answer over 32 MB | Send length; support ranges |
| Update fails "Could not replace the installed version (is it still running?)" | A helper process from the install folder outlived the add-on | End helpers on shutdown |
| The add-on works when run by hand, not in Frequency | Relies on a runtime on `PATH`, a console, stdin, or a relative path not based on the working directory | Ship one `.exe`; use the install folder as base |
| `.cmd`/`.bat` entry leaves processes behind | Frequency kills `cmd.exe`, not its child | Compile to one `.exe` |
| Reachable from the LAN | Bound `0.0.0.0` | Bind `127.0.0.1` |
| `401` from Frequency's calls | Compared against the token without the `Bearer ` prefix, or trimmed/lowercased it | Compare the whole header value with `"Bearer " + token` |

## 6. Reference implementation (Rust)

Compiles with Rust stable (tested with `cargo build --release` on Windows x64). Folder:

```
greeter/
  Cargo.toml
  manifest.json      (§2.2 example)
  pack.ps1
  src/main.rs
```

`Cargo.toml`:

```toml
[package]
name = "greeter"
version = "1.0.0"
edition = "2021"
publish = false

# Keeps this crate out of any surrounding Cargo workspace.
[workspace]

[dependencies]
tiny_http = "0.12"
serde_json = "1"

[profile.release]
opt-level = "s"
lto = true
strip = true
```

`src/main.rs`:

```rust
//! Greeter: a minimal Frequency add-on (protocol v1).
//!
//! Binds 127.0.0.1 on a port the OS picks, prints the ready line on stdout and
//! answers these routes, all behind `Authorization: Bearer $FREQUENCY_ADDON_TOKEN`:
//!   GET  /v1/health    {"ok":true,"version":"1.0.0"}
//!   POST /v1/settings  the full settings object -> {"ok":true}
//!   POST /v1/shutdown  {"ok":true}, then exit
//!   GET  /v1/hello     {"message":"..."}   (capability "example")

use std::io::{Read, Write};
use std::sync::{Arc, Mutex};

use serde_json::{json, Value};
use tiny_http::{Header, Method, Request, Response, Server};

/// Must match "version" in manifest.json.
const VERSION: &str = env!("CARGO_PKG_VERSION");
/// Must match "api" in manifest.json.
const API: u64 = 1;

struct State {
    /// "Bearer <token>", the exact header value every request must carry.
    expected_auth: String,
    settings: Mutex<Value>,
}

fn reply(request: Request, status: u16, body: Value) {
    let content_type = Header::from_bytes("Content-Type", "application/json").expect("valid header");
    let response = Response::from_data(body.to_string().into_bytes())
        .with_status_code(status)
        .with_header(content_type);
    let _ = request.respond(response);
}

/// Compares in constant time, so the token can't be guessed byte by byte.
fn same(left: &[u8], right: &[u8]) -> bool {
    left.len() == right.len() && left.iter().zip(right).fold(0u8, |acc, (a, b)| acc | (a ^ b)) == 0
}

fn authorized(state: &State, request: &Request) -> bool {
    request
        .headers()
        .iter()
        .find(|header| header.field.equiv("Authorization"))
        .is_some_and(|header| same(header.value.as_str().as_bytes(), state.expected_auth.as_bytes()))
}

fn message(settings: &Value) -> String {
    let greeting = settings.get("greeting").and_then(Value::as_str).unwrap_or("Hello");
    let text = format!("{greeting} from an add-on!");
    if settings.get("shout").and_then(Value::as_bool).unwrap_or(false) {
        text.to_uppercase()
    } else {
        text
    }
}

fn handle(state: &State, mut request: Request) {
    if !authorized(state, &request) {
        return reply(request, 401, json!({ "error": "Missing or wrong token." }));
    }
    let method = request.method().clone();
    let path = request.url().split('?').next().unwrap_or("").to_string();
    match (method, path.as_str()) {
        (Method::Get, "/v1/health") => reply(request, 200, json!({ "ok": true, "version": VERSION })),
        (Method::Post, "/v1/settings") => {
            let mut body = String::new();
            let parsed = request
                .as_reader()
                .take(1024 * 1024)
                .read_to_string(&mut body)
                .ok()
                .and_then(|_| serde_json::from_str::<Value>(&body).ok())
                .filter(Value::is_object);
            match parsed {
                Some(settings) => {
                    *state.settings.lock().unwrap() = settings;
                    reply(request, 200, json!({ "ok": true }));
                }
                None => reply(request, 400, json!({ "error": "Expected a JSON object." })),
            }
        }
        (Method::Post, "/v1/shutdown") => {
            reply(request, 200, json!({ "ok": true }));
            eprintln!("greeter: shutting down");
            std::process::exit(0);
        }
        (Method::Get, "/v1/hello") => {
            let text = message(&state.settings.lock().unwrap());
            reply(request, 200, json!({ "message": text }));
        }
        _ => reply(request, 404, json!({ "error": "Not found." })),
    }
}

fn main() {
    let token = std::env::var("FREQUENCY_ADDON_TOKEN").unwrap_or_default();
    if token.is_empty() {
        eprintln!("greeter: FREQUENCY_ADDON_TOKEN is not set; Frequency starts this program.");
        std::process::exit(2);
    }
    let settings = std::env::var("FREQUENCY_ADDON_SETTINGS")
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}));

    // Loopback only, port 0: the OS picks a free port.
    let server = match Server::http("127.0.0.1:0") {
        Ok(server) => Arc::new(server),
        Err(error) => {
            eprintln!("greeter: could not listen: {error}");
            std::process::exit(1);
        }
    };
    let port = server.server_addr().to_ip().map(|addr| addr.port()).unwrap_or(0);
    let state = Arc::new(State {
        expected_auth: format!("Bearer {token}"),
        settings: Mutex::new(settings),
    });

    // Diagnostics go to stderr; Frequency keeps the last lines for Settings.
    eprintln!("greeter: listening on 127.0.0.1:{port}");
    // The one line Frequency waits for, within 10 seconds of the start.
    let mut stdout = std::io::stdout().lock();
    let _ = writeln!(stdout, "{}", json!({ "ready": true, "port": port, "api": API }));
    let _ = stdout.flush();
    drop(stdout);

    // A few workers, so one slow request doesn't block the others.
    let workers: Vec<_> = (0..4)
        .map(|_| {
            let server = server.clone();
            let state = state.clone();
            std::thread::spawn(move || {
                while let Ok(request) = server.recv() {
                    handle(&state, request);
                }
            })
        })
        .collect();
    for worker in workers {
        let _ = worker.join();
    }
}
```

`pack.ps1` (writes `dist\<id>-<version>.zip`; set `$built` to `<cargo package name>.exe`):

```powershell
# Builds the add-on in release mode and writes dist\<id>-<version>.zip with
# manifest.json at the root of the zip, next to the program.
#
#   powershell -ExecutionPolicy Bypass -File pack.ps1

$ErrorActionPreference = 'Stop'
$root = $PSScriptRoot

$manifest = Get-Content -Raw -Path (Join-Path $root 'manifest.json') | ConvertFrom-Json
$id = $manifest.id
$version = $manifest.version
$program = $manifest.entry.'windows-x86_64'   # path inside the zip, e.g. greeter.exe
$built = 'greeter.exe'                         # what cargo builds: <package name>.exe

# The manifest and Cargo.toml must agree on the version (/v1/health reports Cargo's).
$cargoVersion = (Select-String -Path (Join-Path $root 'Cargo.toml') -Pattern '^version\s*=\s*"([^"]+)"' |
  Select-Object -First 1).Matches[0].Groups[1].Value
if ($cargoVersion -ne $version) { throw "manifest.json says $version but Cargo.toml says $cargoVersion" }

cargo build --release --manifest-path (Join-Path $root 'Cargo.toml')
if ($LASTEXITCODE -ne 0) { throw "cargo build failed ($LASTEXITCODE)" }

$dist = Join-Path $root 'dist'
$stage = Join-Path $dist 'stage'
if (Test-Path $stage) { Remove-Item -Recurse -Force $stage }
New-Item -ItemType Directory -Force -Path $stage | Out-Null

Copy-Item (Join-Path $root 'manifest.json') $stage
$target = Join-Path $stage $program
New-Item -ItemType Directory -Force -Path (Split-Path $target) | Out-Null
Copy-Item (Join-Path $root "target\release\$built") $target

$zip = Join-Path $dist "$id-$version.zip"
if (Test-Path $zip) { Remove-Item -Force $zip }
Compress-Archive -Path (Join-Path $stage '*') -DestinationPath $zip
Remove-Item -Recurse -Force $stage

Write-Host "Packed $zip"
```

Commands:

```powershell
powershell -ExecutionPolicy Bypass -File pack.ps1
node path\to\frequency\scripts\check-addon.mjs dist\greeter-1.0.0.zip --run
```

To add a capability, add its routes to the `match` in `handle` and its name to `capabilities`. For `link-player`, a complete JavaScript implementation is in [creating-addons.md §7.2](creating-addons.md#72-link-player). Another language: keep the same structure (env → bind → ready line → routes with auth → exit on shutdown) and compile to one `.exe` (e.g. `bun build --compile --target=bun-windows-x64 server.mjs --outfile <name>.exe`). An `entry` can't carry arguments, so `node server.mjs` can't be an entry.

## 7. Prompt templates

Copy one, fill the `<…>` parts, and give it to your coding agent together with this file.

**New add-on**

```text
Build a Frequency add-on. Follow docs/addons-agent-spec.md exactly; it is the contract.
- id: <my-addon>   name: <My add-on>   author: <you>
- capability: <example | link-player | remote-access>
- what it does: <one paragraph>
- settings: <list of key, type, label, default; or "none">
- language: <Rust, starting from the reference implementation in §6 | JavaScript compiled with Bun>
- minFrequency: <0.5.0, or 0.6.0 for remote-access>
Deliver: manifest.json, the source, pack.ps1 that writes dist/<id>-<version>.zip.
Done means: `node scripts/check-addon.mjs dist/<id>-<version>.zip --run` ends with
"RUN OK" and exit code 0, and every invariant in §3 holds. Run it yourself and
paste the output. Do not install anything into a running Frequency.
```

**Port an existing tool**

```text
Wrap <tool or library> as a Frequency add-on with the <capability> capability.
Read docs/addons-agent-spec.md first. Keep the tool's own code unchanged where
possible; add a small HTTP layer that implements §2.4 to §2.7. The add-on must
ship as one Windows x64 .exe (no runtime on PATH, no .cmd entry). Store state in
FREQUENCY_ADDON_DATA only. Prove it with `node scripts/check-addon.mjs <zip> --run`.
```

**Fix an add-on that fails**

```text
My Frequency add-on <id> fails. The card in Settings says: "<message>".
Its log shows: <last lines>. Use docs/addons-agent-spec.md §2.4 and §5 to find the
cause. Reproduce it with `node scripts/check-addon.mjs <zip> --run`, fix it, and
show the passing run.
```

**Review an add-on**

```text
Review the Frequency add-on in <folder> against docs/addons-agent-spec.md.
Check every MUST in §3 and every rule in §2.2 and §2.8. List each violation with
file and line, then run `node scripts/check-addon.mjs <zip> --run` and report.
```

## 8. Versions

| Frequency | Add-on support |
| --- | --- |
| before 0.5.0 | None |
| 0.5.0 | Add-ons, protocol 1, manifest 1; capabilities `example`, `link-player` |
| 0.6.0 | `remote-access`; phone "Stream" sends links through `POST /v1/link/items` (nothing new to implement) |
| 0.7.0 | Built-in "Phone app (anywhere)"; `remote-access` stays for alternatives; the add-on id `remote` is never started (nothing new to implement) |

`manifest` and `api` change only for breaking changes. Within protocol 1, Frequency may add optional manifest fields, environment variables, capabilities and routes; add-ons MUST ignore what they don't know.
