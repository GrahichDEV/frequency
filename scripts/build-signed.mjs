// `npm run release:build`: `tauri build` with the updater signing key set, so the NSIS
// installer gets its .sig next to it (bundle.createUpdaterArtifacts in tauri.conf.json).
//
// The key never lives in the repo. It is read from, in order:
//   TAURI_SIGNING_PRIVATE_KEY        the key itself (CI secrets), used as is
//   TAURI_SIGNING_PRIVATE_KEY_PATH   a path to the key file
//   ~/.tauri/frequency-updater.key   the default (`npx tauri signer generate -w <that path>`)
// TAURI_SIGNING_PRIVATE_KEY_PASSWORD is passed through ("" for a key without a password).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const env = { ...process.env }

if (!env.TAURI_SIGNING_PRIVATE_KEY) {
  const keyPath =
    env.TAURI_SIGNING_PRIVATE_KEY_PATH || join(homedir(), '.tauri', 'frequency-updater.key')
  if (!existsSync(keyPath)) {
    console.error(
      `No updater signing key at ${keyPath}.\n` +
        'Set TAURI_SIGNING_PRIVATE_KEY_PATH, or create one with\n' +
        `  npx tauri signer generate -w "${keyPath}"\n` +
        'and put the printed public key in src-tauri/tauri.conf.json (plugins.updater.pubkey).',
    )
    process.exit(1)
  }
  env.TAURI_SIGNING_PRIVATE_KEY = readFileSync(keyPath, 'utf8').trim()
  console.log(`Signing updates with ${keyPath}`)
}
env.TAURI_SIGNING_PRIVATE_KEY_PASSWORD ??= ''
// Releases must be code-signed (signing/sign.ps1 only warns for local/fork builds).
env.FREQUENCY_REQUIRE_SIGNING = '1'

// Updater artifacts (.sig) only for releases; plain `npm run app:build` needs no key.
const updater = JSON.stringify({ bundle: { createUpdaterArtifacts: true } })
// The CLI runs through node directly, not npx: a Windows shell would strip the JSON quotes.
const cli = fileURLToPath(new URL('../node_modules/@tauri-apps/cli/tauri.js', import.meta.url))
const result = spawnSync(process.execPath, [cli, 'build', '--config', updater, ...process.argv.slice(2)], {
  stdio: 'inherit',
  env,
})
process.exit(result.status ?? 1)
