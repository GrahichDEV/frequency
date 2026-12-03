# Notes for coding agents

Frequency is a Windows desktop media library and player: Tauri 2, a React + TypeScript UI in `src/`, Rust in `src-tauri/`. The README has the project layout and build commands.

## Building a Frequency add-on

Read [docs/addons-agent-spec.md](docs/addons-agent-spec.md) first. It is the complete contract (manifest, environment, ready line, routes, capabilities, zip rules), with invariants, a definition-of-done test list, a reference implementation and prompt templates. Background and worked examples are in [docs/creating-addons.md](docs/creating-addons.md); the reference is [docs/addons.md](docs/addons.md). The code in `src-tauri/src/addons/` is the source of truth.

Verify an add-on yourself before calling it done:

```powershell
node scripts/check-addon.mjs path\to\<id>-<version>.zip --run
```

It must end with `RUN OK` and exit code `0`. Don't install test add-ons into a Frequency the user is running.

## Changing Frequency itself

- Checks before a pull request: `npm run build`, and `cargo check` in `src-tauri`. Add-on host tests: `cargo test --lib addons` in `src-tauri`.
- "Phone app (anywhere)" (`src-tauri/src/phone/remote/`): `pairing.rs`, `wire.rs` and the `ALPN` / server constants are copies of `frequency-remote-core`, which the Android app is built from. Keep them byte-for-byte compatible; a change there breaks phones already in use.
- When you change the add-on rules in `src-tauri/src/addons/manifest.rs` or `package.rs`, update `scripts/check-addon.mjs` (it mirrors them) and the three add-on documents.
