# Creating add-ons

This guide walks you through writing, packing, testing and publishing a Frequency add-on. It starts with a small working add-on and then covers settings, each capability, packaging, debugging and publishing.

Three documents cover add-ons:

| Document | Use it for |
| --- | --- |
| **This guide** | Learning how to build an add-on, step by step. |
| [addons.md](addons.md) | The precise reference: manifest, lifecycle, protocol, proxy, security model. When this guide and the reference differ, the reference wins. |
| [addons-agent-spec.md](addons-agent-spec.md) | A compact contract with checklists and tests, written so a coding agent can build an add-on from that one file. Hand it to your agent. |

Every code listing in this guide was built and run against Frequency 0.6.0.

## Contents

1. [What an add-on is](#1-what-an-add-on-is)
2. [Prerequisites](#2-prerequisites)
3. [How Frequency runs an add-on](#3-how-frequency-runs-an-add-on)
4. [Your first add-on, in Rust](#4-your-first-add-on-in-rust)
5. [The same add-on in JavaScript](#5-the-same-add-on-in-javascript)
6. [Settings](#6-settings)
7. [Capabilities, with worked examples](#7-capabilities-with-worked-examples)
8. [Packing the zip](#8-packing-the-zip)
9. [Checking a package before you install it](#9-checking-a-package-before-you-install-it)
10. [Installing it for testing](#10-installing-it-for-testing)
11. [Reading the add-on's log](#11-reading-the-add-ons-log)
12. [Debugging tips](#12-debugging-tips)
13. [Versions, updates and minFrequency](#13-versions-updates-and-minfrequency)
14. [Security rules](#14-security-rules)
15. [Publishing checklist](#15-publishing-checklist)

## 1. What an add-on is

An add-on is a separate program that Frequency starts and talks to. You ship it as a `.zip` with a `manifest.json` and your program inside. The user installs the zip from **Settings → Add-ons → Install add-on…**. From then on, Frequency starts your program as a child process whenever the add-on is on, and sends it HTTP requests on `127.0.0.1`.

You can write it in any language that produces a program Windows can start. The protocol is plain HTTP and JSON.

An add-on has no user interface of its own inside Frequency. It declares **capabilities**, and Frequency decides how to show them. Its settings are declared in the manifest and drawn by Frequency.

### What add-ons can do today

| Capability | Since Frequency | What the user gets |
| --- | --- | --- |
| `example` | 0.5.0 | A message from the add-on on its card in Settings. For learning and testing. |
| `link-player` | 0.5.0 | Pasted links play right away without being saved. The items show up in the library with a cloud mark, go into playlists, can be kept offline later, and play on the phone page too. |
| `remote-access` | 0.6.0 | A phone reaches the library from outside the home network another way, for example through a tunnel or a VPN. Frequency 0.7.0 has this built in for its own phone app; the capability is for alternatives. |

### When to write an add-on

Write an add-on when a feature:

- needs a long-running process, its own dependencies or its own network code;
- serves one capability above in a new way (for example a different source of streamable links, or a different way to reach the PC from outside);
- does not belong in Frequency itself, for example because it targets one particular site or service.

Do not write an add-on when you want to change Frequency's own screens. Add-ons can't add buttons or pages; they fill the slots a capability defines. For a new kind of feature, open an issue or a pull request on Frequency: a new capability needs a change in Frequency first.

## 2. Prerequisites

| You need | Why |
| --- | --- |
| Windows 10 or 11, x64 | Frequency starts the `windows-x86_64` entry of your manifest. |
| Frequency 0.5.0 or newer (0.6.0 for `remote-access`) | Earlier versions have no add-on support. |
| A toolchain that builds a Windows `.exe` | The Rust path below uses [Rust](https://rustup.rs) stable with the MSVC build tools. The JavaScript path uses [Bun](https://bun.sh) to compile a single `.exe`. |
| [Node.js](https://nodejs.org) 18 or newer | Runs `scripts/check-addon.mjs`, the package checker. |
| PowerShell and `curl.exe` | Both ship with Windows 10 and 11. |
| A clone of this repository (optional) | For `addons/hello/` and `scripts/check-addon.mjs`. You can also copy the checker on its own; it has no dependencies. |

## 3. How Frequency runs an add-on

```
1. Frequency starts your program
   - working directory: the add-on's install folder
   - stdin closed, no console window
   - environment: FREQUENCY_ADDON_TOKEN, FREQUENCY_ADDON_SETTINGS, ... (see below)
2. Your program binds 127.0.0.1 on port 0 (the OS picks a free port)
3. Your program prints ONE line to stdout, within 10 seconds:
     {"ready":true,"port":53124,"api":1}
4. Frequency sends HTTP requests to 127.0.0.1:53124, each with
     Authorization: Bearer <FREQUENCY_ADDON_TOKEN>
5. To stop it, Frequency sends POST /v1/shutdown and kills the process
   if it is still running 2 seconds later
```

The environment Frequency sets:

| Variable | Value |
| --- | --- |
| `FREQUENCY_ADDON_TOKEN` | Secret for this run (43 characters, base64url). New on every start. Every request carries it. |
| `FREQUENCY_ADDON_ID` | Your add-on's id. |
| `FREQUENCY_ADDON_DATA` | Folder for your own files (caches, databases). Exists before the start. Kept across updates. |
| `FREQUENCY_ADDON_SETTINGS` | Your settings as one JSON object. |
| `FREQUENCY_ADDON_API` | The protocol version, `1`. |
| `FREQUENCY_LIBRARY_DIR` | The user's library folder. |
| `FREQUENCY_VERSION` | Frequency's version, for example `0.6.0`. |
| `FREQUENCY_YTDLP` | Path of Frequency's `yt-dlp`, when it has one. Unset otherwise. |
| `FREQUENCY_FFMPEG` | Path of the `ffmpeg` Frequency uses, when it found one. Unset otherwise. |

Every add-on must answer three routes. All routes live under `/v1/`.

| Route | Answer |
| --- | --- |
| `GET /v1/health` | `{"ok": true, "version": "<your version>"}` |
| `POST /v1/settings` | Body: the full settings object. Answer `{"ok": true}` once applied. |
| `POST /v1/shutdown` | `{"ok": true}`, then exit. |

Any request without the exact `Authorization` header gets `401`. Errors are a non-2xx status with `{"error": "A sentence for the user."}`. Frequency shows that sentence as it is.

## 4. Your first add-on, in Rust

You will build **Greeter**: an add-on with the `example` capability. Its card in Settings shows "Hello from an add-on!", and two settings change the message. It is a trimmed copy of [`addons/hello/`](../addons/hello), the example in this repository.

### 4.1 Create the project

```powershell
cargo new greeter
cd greeter
```

The finished folder looks like this:

```
greeter\
  Cargo.toml
  manifest.json
  pack.ps1
  src\main.rs
```

### 4.2 Cargo.toml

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

`tiny_http` is a small blocking HTTP server. Any HTTP server works, for example `axum` on `tokio` for an async add-on.

### 4.3 manifest.json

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

What each field does, in short (the full rules are in the [manifest reference](addons.md#manifest-reference)):

| Field | Meaning |
| --- | --- |
| `manifest` | Format of this file. Always `1`. |
| `id` | 3 to 40 characters: lowercase letters, digits, dashes; starts with a letter or digit. Installing another package with the same id updates it. Never change it after you publish. |
| `name` | Shown on the card and the install sheet. Up to 60 characters. |
| `version` | Your version, semver (`1.0.0`, `1.1.0-beta.1`). |
| `author`, `description`, `homepage` | Shown to the user. Optional. |
| `minFrequency` | Oldest Frequency your add-on runs on. |
| `api` | Protocol version. Always `1` today. |
| `entry` | The program to start, per platform, as a path inside the zip. Frequency on Windows x64 reads `windows-x86_64`. |
| `capabilities` | What your add-on offers. |
| `settings` | Fields Frequency draws on the add-on's card. |

### 4.4 src/main.rs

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

Points that matter:

- **Bind `127.0.0.1`, port `0`.** Never `0.0.0.0`, never a fixed port.
- **Print the ready line once, then flush.** Nothing else may come first on stdout. Write logs to stderr.
- **Check the token on every request**, including `/v1/health`, and compare in constant time.
- **Exit on `/v1/shutdown`.** Answer first, then exit.

### 4.5 Build it and run it by hand

```powershell
cargo build --release
```

Frequency is not needed to try it. Set the variables Frequency would set, start the program, and call it. This works in Windows PowerShell 5.1 and PowerShell 7:

```powershell
$env:FREQUENCY_ADDON_TOKEN    = 'test-token-0123456789abcdefghijklmnopqrstu'
$env:FREQUENCY_ADDON_ID       = 'greeter'
$env:FREQUENCY_ADDON_DATA     = "$env:TEMP\greeter-test\data"
$env:FREQUENCY_LIBRARY_DIR    = "$env:TEMP\greeter-test\library"
$env:FREQUENCY_ADDON_SETTINGS = '{"greeting":"Hello","shout":false}'
$env:FREQUENCY_ADDON_API      = '1'
$env:FREQUENCY_VERSION        = '0.6.0'
New-Item -ItemType Directory -Force $env:FREQUENCY_ADDON_DATA, $env:FREQUENCY_LIBRARY_DIR | Out-Null

$addon = Start-Process -FilePath .\target\release\greeter.exe -PassThru -NoNewWindow `
  -RedirectStandardOutput "$env:TEMP\greeter-test\stdout.txt" -RedirectStandardError "$env:TEMP\greeter-test\stderr.txt"
Start-Sleep -Seconds 1
$ready = Get-Content "$env:TEMP\greeter-test\stdout.txt" -TotalCount 1 | ConvertFrom-Json
$base = "http://127.0.0.1:$($ready.port)"
$headers = @{ Authorization = "Bearer $env:FREQUENCY_ADDON_TOKEN" }

curl.exe -s -o NUL -w "%{http_code}`n" "$base/v1/health"     # 401: no token
Invoke-RestMethod "$base/v1/health" -Headers $headers          # ok: True, version: 1.0.0
Invoke-RestMethod "$base/v1/settings" -Method Post -Headers $headers -ContentType 'application/json' -Body '{"greeting":"Hi","shout":true}'
Invoke-RestMethod "$base/v1/hello" -Headers $headers           # message: HI FROM AN ADD-ON!
Invoke-RestMethod "$base/v1/shutdown" -Method Post -Headers $headers
Start-Sleep -Milliseconds 500
$addon.HasExited                                              # True
Get-Content "$env:TEMP\greeter-test\stderr.txt"
```

The same in Git Bash or WSL-style shells:

```bash
export FREQUENCY_ADDON_TOKEN=test-token-0123456789abcdefghijklmnopqrstu FREQUENCY_ADDON_ID=greeter \
  FREQUENCY_ADDON_SETTINGS='{"greeting":"Hello","shout":false}' FREQUENCY_ADDON_API=1 FREQUENCY_VERSION=0.6.0 \
  FREQUENCY_ADDON_DATA=/tmp/greeter-data FREQUENCY_LIBRARY_DIR=/tmp/greeter-library
mkdir -p /tmp/greeter-data /tmp/greeter-library
./target/release/greeter.exe > ready.txt 2> stderr.txt &
sleep 1
PORT=$(sed -E 's/.*"port":([0-9]+).*/\1/' ready.txt)
AUTH="Authorization: Bearer $FREQUENCY_ADDON_TOKEN"
curl -s -o /dev/null -w "%{http_code}\n" http://127.0.0.1:$PORT/v1/health        # 401
curl -s -H "$AUTH" http://127.0.0.1:$PORT/v1/health                             # {"ok":true,"version":"1.0.0"}
curl -s -H "$AUTH" -H "Content-Type: application/json" -d '{"greeting":"Hey","shout":true}' http://127.0.0.1:$PORT/v1/settings
curl -s -H "$AUTH" http://127.0.0.1:$PORT/v1/hello                              # {"message":"HEY FROM AN ADD-ON!"}
curl -s -X POST -H "$AUTH" http://127.0.0.1:$PORT/v1/shutdown                   # {"ok":true}, then it exits
```

### 4.6 Pack it

Save this as `pack.ps1` next to `Cargo.toml`. It is the script `addons/hello/pack.ps1` uses, plus a version check and support for an entry in a subfolder:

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

```powershell
powershell -ExecutionPolicy Bypass -File pack.ps1
# Packed ...\greeter\dist\greeter-1.0.0.zip
```

Note `Join-Path $stage '*'`: it zips the **contents** of the stage folder, so `manifest.json` lands at the root of the zip. Zipping the folder itself is the most common packaging mistake.

### 4.7 Check it

```powershell
node path\to\frequency\scripts\check-addon.mjs dist\greeter-1.0.0.zip --run
```

```
OK: Greeter 1.0.0 (id “greeter”, api 1) would install on Frequency 0.6.0, windows-x86_64.
    program: greeter.exe
    capabilities: example
    settings: greeting (string), shout (bool)

Starting C:\Users\you\AppData\Local\Temp\check-addon-greeter-aT1lBb\install\greeter.exe
  pass  ready line after 51 ms: {"api":1,"port":59045,"ready":true}
  pass  GET /v1/health without a token answers 401
  ...
  pass  POST /v1/shutdown answers 2xx and the process exits within 2 seconds
RUN OK: every protocol check passed.
```

Section 9 explains the checker. Then install the zip (section 10).

## 5. The same add-on in JavaScript

The protocol doesn't care about the language. This is Greeter as a Node.js-style program, with no dependencies:

```js
// Greeter in JavaScript: the same add-on as the Rust one, protocol v1.
import http from 'node:http'
import { timingSafeEqual } from 'node:crypto'

const VERSION = '1.0.0' // must match "version" in manifest.json
const API = 1 // must match "api" in manifest.json

const token = process.env.FREQUENCY_ADDON_TOKEN ?? ''
if (!token) {
  console.error('greeter: FREQUENCY_ADDON_TOKEN is not set; Frequency starts this program.')
  process.exit(2)
}
const expected = Buffer.from(`Bearer ${token}`)

let settings = {}
try {
  const parsed = JSON.parse(process.env.FREQUENCY_ADDON_SETTINGS ?? '{}')
  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) settings = parsed
} catch {
  // keep the empty object; the settings route will bring the real values
}

function send(res, status, body) {
  const data = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length })
  res.end(data)
}

function authorized(req) {
  const got = Buffer.from(req.headers.authorization ?? '')
  return got.length === expected.length && timingSafeEqual(got, expected)
}

function readJson(req) {
  return new Promise((resolve) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size <= 1024 * 1024) chunks.push(chunk)
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')))
      } catch {
        resolve(undefined)
      }
    })
  })
}

function message() {
  const greeting = typeof settings.greeting === 'string' ? settings.greeting : 'Hello'
  const text = `${greeting} from an add-on!`
  return settings.shout === true ? text.toUpperCase() : text
}

const server = http.createServer(async (req, res) => {
  if (!authorized(req)) return send(res, 401, { error: 'Missing or wrong token.' })
  const path = (req.url ?? '').split('?')[0]
  const route = `${req.method} ${path}`

  if (route === 'GET /v1/health') return send(res, 200, { ok: true, version: VERSION })
  if (route === 'POST /v1/settings') {
    const body = await readJson(req)
    if (!body || typeof body !== 'object' || Array.isArray(body)) return send(res, 400, { error: 'Expected a JSON object.' })
    settings = body
    return send(res, 200, { ok: true })
  }
  if (route === 'POST /v1/shutdown') {
    res.on('finish', () => process.exit(0))
    return send(res, 200, { ok: true })
  }
  if (route === 'GET /v1/hello') return send(res, 200, { message: message() })
  return send(res, 404, { error: 'Not found.' })
})

// Loopback only, port 0: the OS picks a free port.
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address()
  console.error(`greeter: listening on 127.0.0.1:${port}`)
  // The one line Frequency waits for.
  process.stdout.write(JSON.stringify({ ready: true, port, api: API }) + '\n')
})
```

Save it as `server.mjs`. You can try it with `node server.mjs` and the same environment variables as in 4.5.

### Shipping a script-based add-on

The manifest's `entry` is a **program path with no arguments**. Frequency starts that file directly. It doesn't run `node server.mjs`, and it doesn't look on `PATH` for a runtime. So a script-based add-on has to ship as an executable:

| Approach | Status |
| --- | --- |
| **Compile to one `.exe`** with Bun: `bun build --compile --target=bun-windows-x64 server.mjs --outfile greeter.exe` | Tested with this guide. The `.exe` is about 85 MB and zips to about 40 MB, well within the 200 MB limit. |
| Other single-file compilers: Node's single executable applications, `deno compile`, PyInstaller `--onefile` for Python | Should work the same way (one `.exe` that runs your code). Not tested here; run the checker with `--run` on the result. |
| A `.cmd` or `.bat` entry that starts a bundled `node.exe` | **Avoid.** Windows may start it through `cmd.exe`, but when Frequency has to kill the add-on it ends `cmd.exe` only. Your runtime keeps running, holds the port and locks the install folder, so an update fails until Frequency is closed. |

Then pack `manifest.json` and `greeter.exe` the same way as in 4.6 (copy both into a stage folder, `Compress-Archive -Path stage\* ...`), and check the zip with `--run`.

Python and other runtimes that buffer stdout: flush the ready line (`print(json.dumps(...), flush=True)` in Python). A ready line stuck in a buffer looks to Frequency like a program that never got ready.

## 6. Settings

You declare settings in the manifest. Frequency draws them on your card (gear button), checks the values, stores them, and passes them to you.

| `type` | Drawn as | Value you get | Default when you leave out `default` |
| --- | --- | --- | --- |
| `string` | A text field. Saved when the user leaves the field or presses Enter. | A string, at most 2000 bytes of UTF-8. | `""` |
| `bool` | A switch. Saved at once. | `true` or `false` | `false` |
| `choice` | A drop-down list of the `options`. Saved at once. | One of the option `value`s. | The first option's `value` |

```json
"settings": [
  { "key": "greeting", "type": "string", "label": "Greeting", "hint": "The first word of the message.", "default": "Hello" },
  { "key": "shout", "type": "bool", "label": "Shout", "default": false },
  { "key": "ending", "type": "choice", "label": "Ending", "default": "!",
    "options": [ { "value": "!", "label": "Exclamation mark" }, { "value": ".", "label": "Full stop" } ] }
]
```

How the values reach you:

- **At start:** `FREQUENCY_ADDON_SETTINGS` holds the full object, every declared key.
- **While running:** each change sends `POST /v1/settings` with the full object again (not only the changed key). Answer `{"ok": true}` once you have applied it. If you answer with an error, or don't answer within 10 seconds, the value is still saved and the user sees "Saved, but the add-on didn't take the new settings: …" with your error sentence.
- **While off:** the value is saved and arrives with the next start.

Frequency only stores values that fit your schema. A stored value that no longer fits after an update (a removed option, a changed type) falls back to the default. A key you remove from the manifest disappears from the object; a key you rename starts from its default.

Rules (from `manifest.rs`): at most 50 settings; `key` is 1 to 40 characters of `A–Z a–z 0–9 _ - .` and unique; `label` up to 80 characters; `hint` up to 200; a `choice` has 1 to 50 options with unique, non-empty values of at most 100 bytes.

There is no number type. Use a `string` and parse it, or a `choice`.

**Special key:** a `link-player` add-on that declares a `choice` with the key `quality` also gets that choice in Frequency's title bar while pasted links are set to Stream.

**Secrets:** settings are stored as plain JSON in `addons.json` in Frequency's app data folder. Don't ask users for passwords in a setting if you can avoid it.

## 7. Capabilities, with worked examples

You declare capabilities in the manifest. Frequency only uses a capability while your add-on is **on and running**. Unknown capability names don't block the install; Frequency ignores them and shows a warning on the card.

### 7.1 example

One route:

| Route | Answer |
| --- | --- |
| `GET /v1/hello` | `{"message": "<text>"}` |

While the add-on runs, its card shows the message under "Message from <name>", and asks again after every settings change. Greeter (section 4) is the full example. Use this capability to learn the protocol and to test your packaging; real add-ons offer one of the other capabilities.

### 7.2 link-player

A `link-player` add-on lets Frequency play links without saving files. The add-on keeps a list of links ("items"), tells Frequency what each item is, and serves the audio by byte range. The [link-player reference](addons.md#link-player) has the full contract; this section shows a working example.

**What Frequency calls, and when:**

| When | Call |
| --- | --- |
| The library loads, the add-on (re)starts | `GET /v1/link/items` |
| The user pastes a link with Stream on, or picks *Stream all* in a playlist | `POST /v1/link/items` with `{"url"}`, plus `title`, `channel`, `thumbnail`, `duration` when Frequency already knows them |
| An item plays (desktop or phone) | `GET /v1/link/media/{id}` through the media proxy, with `Range` requests |
| About 15 seconds before the next queued item | `POST /v1/link/prefetch/{id}` |
| A media error during playback | `POST /v1/link/prefetch/{id}?force=1`, then one reload at the same position |
| *Remove from streaming*, or after *Keep offline* finished | `DELETE /v1/link/items/{id}` |
| The phone page builds its library | `GET /v1/link/items` (items with `available: false` are left out) |

`POST /v1/link/resolve` is part of the contract, but Frequency 0.6.0 doesn't call it yet. Implement it anyway; it's the same code as adding without saving.

**Worked example: "Direct links".** This add-on plays direct links to audio files (`https://…/song.mp3`). It is the smallest complete link-player: it keeps its list in the library folder, resolves a link with a `HEAD` request, and serves media by passing the `Range` header to the file's server. It runs on Node.js 18 or newer and compiles with Bun like section 5.

`manifest.json`:

```json
{
  "manifest": 1,
  "id": "direct-links",
  "name": "Direct links",
  "version": "1.0.0",
  "description": "Plays direct links to audio files without saving them.",
  "minFrequency": "0.5.0",
  "api": 1,
  "entry": { "windows-x86_64": "direct-links.exe" },
  "capabilities": ["link-player"]
}
```

`server.mjs`:

```js
// "Direct links": a link-player add-on that streams direct links to audio files
// (https://…/song.mp3). Protocol v1, capability "link-player".
import http from 'node:http'
import { createHash, timingSafeEqual } from 'node:crypto'
import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { Readable } from 'node:stream'

const VERSION = '1.0.0'
const token = process.env.FREQUENCY_ADDON_TOKEN ?? ''
if (!token) {
  console.error('direct-links: FREQUENCY_ADDON_TOKEN is not set; Frequency starts this program.')
  process.exit(2)
}
const expected = Buffer.from(`Bearer ${token}`)
const id = process.env.FREQUENCY_ADDON_ID ?? 'direct-links'
// The list lives in the library folder, so it moves with the library.
const listFile = join(process.env.FREQUENCY_LIBRARY_DIR ?? '.', `${id}.json`)

let items = []
try {
  items = JSON.parse(readFileSync(listFile, 'utf8')).items ?? []
} catch {
  // no list yet
}

function save() {
  const temp = `${listFile}.tmp`
  writeFileSync(temp, JSON.stringify({ version: 1, items }, null, 2))
  renameSync(temp, listFile) // atomic: a crash never leaves half a file
}

function send(res, status, body) {
  if (body === undefined) {
    res.writeHead(status)
    return res.end()
  }
  const data = Buffer.from(JSON.stringify(body))
  res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': data.length })
  res.end(data)
}

function authorized(req) {
  const got = Buffer.from(req.headers.authorization ?? '')
  return got.length === expected.length && timingSafeEqual(got, expected)
}

async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    return undefined
  }
}

/** Canonical form of a link, or null when it isn't an http(s) link. */
function canonical(url) {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    parsed.hash = ''
    return parsed.toString()
  } catch {
    return null
  }
}

/** Details of a link without saving anything: a HEAD request to the file. */
async function resolveLink(url, hints = {}) {
  const itemId = createHash('sha256').update(url).digest('hex').slice(0, 16)
  const fallbackTitle = decodeURIComponent(new URL(url).pathname.split('/').pop() || url)
  const item = {
    id: itemId,
    url,
    title: typeof hints.title === 'string' ? hints.title : fallbackTitle,
    channel: typeof hints.channel === 'string' ? hints.channel : null,
    thumbnail: typeof hints.thumbnail === 'string' && hints.thumbnail.startsWith('https://') ? hints.thumbnail : null,
    duration: typeof hints.duration === 'number' ? hints.duration : null,
    addedAt: Date.now(),
    available: true,
    note: null,
  }
  try {
    const head = await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(15000) })
    const type = head.headers.get('content-type') ?? ''
    if (!head.ok || !(type.startsWith('audio/') || type.startsWith('video/'))) {
      item.available = false
      item.note = head.ok ? 'This link is not an audio file.' : `The site answered ${head.status}.`
    }
  } catch {
    item.available = false
    item.note = "The site couldn't be reached."
  }
  return item
}

async function media(req, res, item) {
  const headers = {}
  if (req.headers.range) headers.Range = req.headers.range // Frequency passes "bytes=…" through
  let upstream
  try {
    upstream = await fetch(item.url, { headers, signal: AbortSignal.timeout(30000) })
  } catch {
    return send(res, 502, { error: "The site couldn't be reached." })
  }
  if (upstream.status === 404 || upstream.status === 410 || upstream.status === 403) {
    item.available = false
    item.note = `The site answered ${upstream.status}.`
    save()
    return send(res, 410, { error: 'This item is no longer available.' })
  }
  const length = upstream.headers.get('content-length')
  if (!upstream.ok || length === null) return send(res, 502, { error: 'The site did not send a file of known length.' })
  const out = {
    'Content-Type': upstream.headers.get('content-type') ?? 'application/octet-stream',
    'Content-Length': length,
    'Accept-Ranges': 'bytes',
  }
  const range = upstream.headers.get('content-range')
  if (upstream.status === 206 && range) out['Content-Range'] = range
  res.writeHead(upstream.status, out)
  Readable.fromWeb(upstream.body).pipe(res)
}

const server = http.createServer(async (req, res) => {
  if (!authorized(req)) return send(res, 401, { error: 'Missing or wrong token.' })
  const path = (req.url ?? '').split('?')[0]
  const query = new URLSearchParams((req.url ?? '').split('?')[1] ?? '')
  const route = `${req.method} ${path}`
  const [, , area, kind, itemId] = path.split('/') // "", "v1", "link", kind, id
  const find = () => items.find((item) => item.id === decodeURIComponent(itemId ?? ''))

  if (route === 'GET /v1/health') return send(res, 200, { ok: true, version: VERSION })
  if (route === 'POST /v1/settings') return send(res, 200, { ok: true })
  if (route === 'POST /v1/shutdown') {
    res.on('finish', () => process.exit(0))
    return send(res, 200, { ok: true })
  }
  if (area !== 'link') return send(res, 404, { error: 'Not found.' })

  if (route === 'POST /v1/link/resolve' || route === 'POST /v1/link/items') {
    const body = await readJson(req)
    const url = canonical(body?.url)
    if (!url) return send(res, 400, { error: 'That is not an http(s) link.' })
    if (route === 'POST /v1/link/resolve') return send(res, 200, { item: await resolveLink(url, body) })
    const known = items.find((item) => item.url === url)
    if (known) return send(res, 200, { item: known }) // idempotent by canonical link
    const item = await resolveLink(url, body)
    items.unshift(item)
    save()
    return send(res, 200, { item })
  }
  if (route === 'GET /v1/link/items') return send(res, 200, { items })

  const item = find()
  if (!item) return send(res, 404, { error: 'No such item.' })
  if (req.method === 'DELETE' && kind === 'items') {
    items = items.filter((entry) => entry !== item)
    save()
    return send(res, 204)
  }
  if (req.method === 'GET' && kind === 'media') {
    if (!item.available) return send(res, 410, { error: item.note ?? 'This item is not available.' })
    return media(req, res, item)
  }
  if (req.method === 'POST' && kind === 'prefetch') {
    if (query.get('force') === '1' || !item.available) Object.assign(item, await resolveLink(item.url, item), { addedAt: item.addedAt })
    save()
    return send(res, 204)
  }
  return send(res, 404, { error: 'Not found.' })
})

server.listen(0, '127.0.0.1', () => {
  const { port } = server.address()
  console.error(`direct-links: listening on 127.0.0.1:${port}, list in ${listFile}`)
  process.stdout.write(JSON.stringify({ ready: true, port, api: 1 }) + '\n')
})
```

Build and pack:

```powershell
bun build --compile --target=bun-windows-x64 server.mjs --outfile direct-links.exe
New-Item -ItemType Directory -Force stage, dist | Out-Null
Copy-Item manifest.json, direct-links.exe stage
Compress-Archive -Path stage\* -DestinationPath dist\direct-links-1.0.0.zip -Force
Remove-Item -Recurse -Force stage
node path\to\frequency\scripts\check-addon.mjs dist\direct-links-1.0.0.zip --run
```

What to get right in a link-player:

- **Item ids** are 1 to 64 characters of `A–Z a–z 0–9 - _`, stable for the same link (a hash of the canonical link works). Frequency stores `addon:<add-on id>:<item id>` in playlists, and the phone page skips items with other ids.
- **Adding is idempotent.** The same link twice returns the saved item.
- **Media must have a known length.** Answer `206` with `Content-Range`, `Content-Length`, `Content-Type` and `Accept-Ranges: bytes` for range requests, `200` with `Content-Length` otherwise. Frequency cuts long answers into 4 MB pieces; without a length it buffers at most 32 MB and then fails.
- **An item that can't play** is either saved with `available: false` and a `note`, or refused with a 4xx and an error. Media for it answers `410` with an error.
- **Storage:** keep the list in `<FREQUENCY_LIBRARY_DIR>/<add-on id>.json`, written atomically (temporary file, then rename). Links and details only, never media.
- **Thumbnails** must be `https://` links or `null`; the phone page drops others.
- **`FREQUENCY_YTDLP` and `FREQUENCY_FFMPEG`** are there for add-ons that resolve pages to media. Handle them being unset.

### 7.3 remote-access

**Frequency has its own remote access since 0.7.0.** Settings › Listen on your phone › *Phone app (anywhere)* connects the Frequency phone app peer to peer (iroh, with the relay `relay.lagano.dev`); see the README. This capability is for **alternatives**: another tunnel, a VPN, a different relay or phone app. The first-party *Remote access* add-on (id `remote`) that this feature grew out of is switched off and never started by 0.7.0 and later. If the built-in feature and a `remote-access` add-on are both on, both run (they are separate ways in), but Settings shows only the built-in pairing code, with a note that the add-on is running too.

A `remote-access` add-on brings "Listen on your phone" to phones outside the home network, for example over a tunnel to a phone app. It does that by forwarding requests to the phone server that Frequency runs on this PC. Frequency tells it where that server is and gives it the server's key. The [remote-access reference](addons.md#remote-access) has the full contract. This capability needs Frequency 0.6.0; set `"minFrequency": "0.6.0"`.

**1. Receive the phone server's address.** Frequency calls this route right after your ready line, when the user turns "Listen on your phone" on or off, and when the user makes a new link:

| Route | Body | Answer |
| --- | --- | --- |
| `POST /v1/remote/phone` | `{"url": "http://127.0.0.1:47800", "key": "<phone key>"}`, or `{"url": null, "key": null}` while the phone server is off | `{"ok": true}` |

**2. Forward only what the phone needs**, with the key as the cookie `frequency_key`. This fragment (JavaScript, to add to a server like the ones above) shows both parts:

```js
let phone = { url: null, key: null }

// In the request handler, next to /v1/health:
if (route === 'POST /v1/remote/phone') {
  const body = await readJson(req)
  phone = {
    url: typeof body?.url === 'string' ? body.url : null,
    key: typeof body?.key === 'string' ? body.key : null,
  }
  return send(res, 200, { ok: true })
}

// Called by your tunnel for each request a paired phone makes.
const FORWARDED = [
  /^\/api\/library$/, /^\/api\/capabilities$/, /^\/api\/sends$/,
  /^\/media\/[0-9a-f]{32}$/, /^\/art\/[0-9a-f]{32}$/,
  /^\/addon\/[a-z0-9-]{3,40}\/v1\/link\/media\/[A-Za-z0-9_-]{1,64}$/, // items of a link-player add-on
]
async function forwardGet(path, range) {
  if (!phone.url) return new Response('Listen on your phone is off.', { status: 503 })
  if (!FORWARDED.some((pattern) => pattern.test(path))) return new Response('Not found', { status: 404 })
  const headers = { Cookie: `frequency_key=${phone.key}` }
  if (range) headers.Range = range
  return fetch(phone.url + path, { headers, redirect: 'manual' })
}
```

`POST /api/send` (a link sent from the phone) can be forwarded the same way with its JSON body. Never pass on a `?k=` query from outside, and never show, log or send the key anywhere else.

**3. Offer a pairing code (optional).** If you answer `GET /v1/remote/pairing`, Settings › Listen on your phone shows a second QR code with your add-on's name while the phone server is on (and the built-in *Phone app (anywhere)* is off). It asks again every 4 seconds:

```json
{ "uri": "your-scheme://pair?…", "name": "Frequency on DESKTOP-1", "online": true, "phoneServer": true,
  "phones": [ { "id": "a1b2c3d4e5", "client": "Phone app 1.0", "path": "direct", "rttMs": 42 } ] }
```

| Field | Meaning |
| --- | --- |
| `uri` | What the QR code contains. Your phone app reads it. |
| `online` | `true` shows "Online and reachable.", `false` shows "Getting online…". |
| `phones` | Connected phones. `path` is `direct`, `relay` or `none`; `rttMs` is a number or `null`. |
| `name`, `phoneServer` | Part of the contract; not shown by Frequency 0.6.0 or 0.7.0. |

`POST /v1/remote/pairing/renew` (same answer) is the card's **New pairing code** button: replace your pairing secret, so paired phones must scan again.

**4. Windows Firewall.** Direct peer-to-peer connections arrive as inbound UDP, which Windows drops for programs without a rule. When a `remote-access` add-on is installed or updated, Frequency asks Windows once (a UAC prompt) for an inbound UDP rule for your program only, named *Frequency add-on: &lt;id&gt;* (the built-in feature has its own rule, *Frequency phone app*). The rule is tied to the program's path, so keep your `entry` path the same across versions. If you rename the `.exe`, users get the prompt again.

## 8. Packing the zip

The zip must look like this:

```
greeter-1.0.0.zip
  manifest.json        ← at the root, not inside a folder
  greeter.exe          ← the path in "entry"
  (any other files your program needs, in any subfolders)
```

Rules Frequency checks (details in [the package reference](addons.md#the-package)):

| Rule | Limit |
| --- | --- |
| Zip size | 200 MB |
| Files and folders | 2000 entries |
| Unpacked size | 1 GB |
| `manifest.json` | 256 KB, at the zip root |
| Entry program | Present in the zip, with exactly the same spelling (the match is case-sensitive) |
| File names | Relative paths only: no `..`, no drive letters, no `:` anywhere, no leading `/` or `\`, no names ending in a dot or space, none of `< > " \| ? *`, no reserved names (`CON`, `NUL`, `COM1`, `LPT1`, … also with an extension), no symbolic links, at most 260 bytes |
| Duplicates | Two files whose names differ only in case are duplicates on Windows; the install fails |

A package that breaks any rule is refused as a whole. Nothing is installed.

Packing with `Compress-Archive` (PowerShell) works. So do 7-Zip and `tar -a -c -f out.zip …`. Use Deflate or no compression.

## 9. Checking a package before you install it

`scripts/check-addon.mjs` applies Frequency's install rules to a zip or a folder, with the same error sentences Frequency shows. It has no dependencies; copy it anywhere.

```powershell
node scripts\check-addon.mjs dist\greeter-1.0.0.zip            # the install rules only
node scripts\check-addon.mjs dist\greeter-1.0.0.zip --run      # also start it and test the protocol
node scripts\check-addon.mjs path\to\unpacked-folder --run     # a folder laid out like the zip
node scripts\check-addon.mjs my.zip --frequency 0.5.0          # check against an older Frequency
node scripts\check-addon.mjs my.zip --json                     # machine-readable result
```

Exit code `0` means Frequency would install it (and, with `--run`, every protocol check passed). `1` means it would refuse it, or a check failed. `2` means wrong usage.

With `--run`, the checker unpacks the zip to a temporary folder, starts your program with the same environment variables Frequency sets (with a random token and temporary data and library folders), and checks: the ready line within 10 seconds, `401` without or with a wrong token, `/v1/health`, `/v1/settings`, a `404` for an unknown route, the routes of each declared capability, that the port isn't reachable from the network, and that `/v1/shutdown` ends the process within 2 seconds. It kills the program at the end and deletes the temporary folder.

It also prints notes for things Frequency accepts but that are probably mistakes, such as a capability that needs a newer Frequency than your `minFrequency`.

If you have built Frequency from source, you can also run Frequency's own Rust code on a zip:

```powershell
cd src-tauri
$env:FREQUENCY_CHECK_ADDON = 'C:\path\to\greeter-1.0.0.zip'
cargo test --lib check_addon_package -- --ignored --nocapture
```

## 10. Installing it for testing

1. In Frequency, open **Settings → Add-ons → Install add-on…** and pick your zip.
2. The install sheet shows the name, author, version, the capabilities in plain words and the trust warning. Check that they read well. If an older version is installed, the sheet says which one it replaces.
3. Click **Install**. A new add-on starts at once. The card shows **Starting…**, then **Running**.
4. Change a setting with the gear button and watch the add-on pick it up.

To install a new build, install the new zip the same way: same `id`, so it replaces the old one. A running copy is stopped first and started again afterwards. Settings and the data folder stay. To start over, open the gear menu, choose **Remove…**, and tick *Also delete its settings and saved data*.

Where Frequency keeps things (in `%APPDATA%\com.grabbit.desktop`):

| Path | Contents |
| --- | --- |
| `addons\<id>\` | Your unpacked package. Replaced as a whole on update. Don't write here. |
| `addons-data\<id>\` | Your data folder (`FREQUENCY_ADDON_DATA`). |
| `addons.json` | On/off state and settings of every add-on. |

## 11. Reading the add-on's log

Frequency keeps the last 40 lines your program writes to **stderr**, each cut to 500 characters. Lines on stdout after the ready line go into the same log. Frequency adds its own lines there too; they start with `[frequency]`, for example `[frequency] the add-on stopped unexpectedly (exit code: 1)`.

The card shows the log only when the add-on has **failed**: the reason in one sentence, then the last 12 lines. A running add-on shows no log. If you need to see what a running add-on does, also write a log file into `FREQUENCY_ADDON_DATA`, and run it outside Frequency with `check-addon.mjs --run`, which prints the stderr it saw.

The reasons you can see on a failed card:

| Message | Cause |
| --- | --- |
| The add-on didn't report that it was ready within 10 seconds. | No ready line in time. Often stdout buffering, or slow work before the ready line. |
| The add-on stopped right after starting. | The process exited before its ready line. Look at the stderr lines below it. |
| The add-on printed something other than its ready line. | The first non-blank stdout line isn't JSON. Something printed a banner or a log line to stdout. |
| The add-on's first line didn't say it was ready. | The JSON lacks `"ready": true`. |
| The add-on reported a different protocol version than its manifest (1). | `api` in the ready line differs from the manifest's `api`. |
| The add-on's ready line has no valid port. | `port` is missing, `0`, or above 65535. |
| The add-on's program “x.exe” is missing. Reinstall the add-on. | The install folder lost the program (for example an antivirus removed it). |
| Could not start Greeter: … | Windows couldn't start the program (wrong architecture, blocked file). |
| Stopped unexpectedly 4 times within 5 minutes, so Frequency gave up. Turn it off and on to try again. | The restart policy below ran out. |

**Restart policy:** if your add-on exits on its own while running, Frequency restarts it after one second, up to 3 times within 5 minutes; the 4th exit marks it failed. If a restart itself fails (for example no ready line), the add-on is marked failed at once. Turning it off and on resets the count.

## 12. Debugging tips

- **Test outside Frequency first.** `check-addon.mjs --run` gives a precise failure for most problems in seconds.
- **Keep stdout clean.** Only the ready line goes there. Libraries that print to stdout at start-up break it; point them at stderr.
- **Flush the ready line.** C's `printf`, Python's `print` and some runtimes buffer stdout when it is a pipe. Flush right after the ready line.
- **Get ready fast.** Bind, print the ready line, and only then load caches or warm up. The 10 seconds include process start-up.
- **Bind `127.0.0.1` only.** `0.0.0.0` makes your add-on reachable from the network; the checker reports it.
- **Don't start helper processes before the ready line.** Frequency puts your process into a Windows job object right after it starts; a helper started in that first instant can escape it. Helpers started later belong to the job and end when Frequency ends.
- **End your own helpers on `/v1/shutdown`.** When Frequency stops your add-on it ends your main process only. A helper that keeps running holds files in the install folder, and the next update fails with "Could not replace the installed version (is it still running?)".
- **Errors are for users.** Frequency shows your `{"error": "…"}` sentence as it is. Without one it shows the first 300 characters of the body, or "The add-on answered with HTTP <status>."
- **Timeouts Frequency uses:** connect 3 s; JSON calls from the UI 120 s; `/v1/settings` 10 s; `/v1/shutdown` 0.8 s; `/v1/remote/phone` 5 s; media 120 s per request. Answers over 8 MB (JSON) are refused.
- **Paths you can be called on** start with `/v1/`, are at most 2048 characters of printable ASCII, and never contain `..`, `//`, `\` or `#`. URL-encode ids you put in paths.
- **Library folder changes restart running add-ons**, so `FREQUENCY_LIBRARY_DIR` is always current.
- **Antivirus.** Some scanners flag freshly compiled single-file executables. Sign your `.exe` if you can.

## 13. Versions, updates and minFrequency

**Your version.** `version` is semver. Raise it with every release, and report the same value from `/v1/health`. Installing a package with the same `id` replaces the installed one, also with an older version; the install sheet shows which version it replaces.

**Updates.** Frequency has no automatic update for add-ons. Users download the new zip and install it over the old one. On update:

- a running copy is stopped, the folder is replaced, and the add-on starts again if it was on;
- `addons-data\<id>\` and the settings stay;
- settings are re-checked against the new schema (see section 6);
- for `remote-access`, the firewall rule is checked again.

Keep the format of your files in `FREQUENCY_ADDON_DATA` readable by newer versions, or migrate them on start.

**minFrequency.** Set it to the oldest Frequency that has everything you use:

| You use | Set `minFrequency` to at least |
| --- | --- |
| Add-ons at all, `example`, `link-player` | `0.5.0` |
| `remote-access` | `0.6.0` |

An older Frequency refuses to install the package with "Greeter needs Frequency 0.6.0 or newer (this is 0.5.0). Update Frequency first." Pre-release builds of Frequency count as their release (a `0.6.0-beta` build accepts `"minFrequency": "0.6.0"`).

**`manifest` and `api`** are integers that change only for breaking changes. Both are `1` today. Within a version, Frequency may add optional manifest fields, environment variables, capabilities and routes; ignore what you don't know.

## 14. Security rules

An add-on is trusted code: it runs as the user, with the same rights as Frequency, and Frequency doesn't sandbox it. Users trust you when they install it. Keep that trust:

- Bind `127.0.0.1` only, on a port the OS picks.
- Check `Authorization: Bearer <token>` on every request, in constant time. Answer `401` otherwise.
- Never log, show or send the token anywhere.
- Never log, show or send the phone key (`remote-access`) anywhere except the loopback phone server.
- Write only to `FREQUENCY_ADDON_DATA` and, for a link-player, your one list file in the library folder. Treat the install folder as read-only.
- Don't download and run code at run time. Ship what you run in the zip, or use the `yt-dlp` and `ffmpeg` Frequency passes you.
- Talk to the network only for what your add-on does, and say so in `description`.
- Validate everything you receive: links, ids, ranges, JSON.
- Keep `description` honest. The install sheet is where users decide.

## 15. Publishing checklist

- [ ] `id` is final, lowercase, and not used by another add-on you know of.
- [ ] `version` raised; `/v1/health` reports the same version.
- [ ] `minFrequency` covers every capability you declare (table in section 13).
- [ ] `name`, `author`, `description` and `homepage` read well on the install sheet.
- [ ] `node scripts/check-addon.mjs your-addon-x.y.z.zip --run` prints `RUN OK`.
- [ ] Installed on a real Frequency: starts, works, survives an off/on, a settings change, a Frequency restart, and an update from your previous version.
- [ ] Removing it (with and without *Also delete its settings and saved data*) leaves nothing running.
- [ ] No token, key or personal data in logs.
- [ ] The `.exe` is signed, if you can.
- [ ] The zip is named `<id>-<version>.zip` and published where users can find it, for example on your homepage or a GitHub release, with a SHA-256 checksum.

Users find add-ons on the [Frequency add-ons page](https://frequency-l7r7ro.lagano.dev/addons).
