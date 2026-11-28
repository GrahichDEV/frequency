// Publishes the Windows installer to lagano storage (bucket "releases", CDN) and updates
//   releases/latest.json                  the website's download button (fields unchanged)
//   releases/update/windows-x86_64.json   the in-app updater, in Tauri's manifest format
//
//   npm run release:build  # signed build: bundle/nsis/*.exe plus its .exe.sig
//   npm run release        # uploads the exe and points both manifests at it
//
// The build needs the updater signing key (see scripts/build-signed.mjs):
// TAURI_SIGNING_PRIVATE_KEY_PATH, default %USERPROFILE%\.tauri\frequency-updater.key.
// Optional: RELEASE_NOTES="..." for the notes the updater shows.
//
// Needs the lagano CLI signed in and this folder linked: lagano link frequency-l7r7ro
// Installers are uploaded under their version and never overwritten; only the manifests change.
// Forks: change plugins.updater.endpoints (and pubkey) in src-tauri/tauri.conf.json.
import { createHash } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync, statSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const root = new URL('..', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')
const conf = JSON.parse(readFileSync(join(root, 'src-tauri', 'tauri.conf.json'), 'utf8'))
const version = conf.version
const name = `${conf.productName}_${version}_x64-setup.exe`
const exe = join(root, 'src-tauri', 'target', 'release', 'bundle', 'nsis', name)

let size
try {
  size = statSync(exe).size
} catch {
  console.error(`Not found: ${exe}\nRun npm run release:build first.`)
  process.exit(1)
}

// The updater only installs builds signed with the key whose public half is in tauri.conf.json.
let signature
try {
  signature = readFileSync(`${exe}.sig`, 'utf8').trim()
} catch {
  console.error(
    `Not found: ${exe}.sig\nBuild with the updater signing key: npm run release:build ` +
      '(TAURI_SIGNING_PRIVATE_KEY_PATH, default %USERPROFILE%\\.tauri\\frequency-updater.key).',
  )
  process.exit(1)
}

const lagano = (...args) =>
  execFileSync(process.platform === 'win32' ? 'lagano.cmd' : 'lagano', args, {
    cwd: root,
    encoding: 'utf8',
    shell: process.platform === 'win32',
  }).trim()

const path = `windows/${name}`
const listing = lagano('storage', 'ls', 'releases/windows')
if (listing.includes(name) && !process.argv.includes('--force')) {
  console.error(`releases/${path} already exists. Bump the version in tauri.conf.json (or pass --force).`)
  process.exit(1)
}

const sha256 = createHash('sha256').update(readFileSync(exe)).digest('hex')
console.log(`Uploading ${name} (${(size / 1048576).toFixed(1)} MB, sha256 ${sha256.slice(0, 12)}…)`)
lagano('storage', 'cp', exe, `releases/${path}`)
const url = lagano('storage', 'url', `releases/${path}`).split(/\s+/).find((s) => s.startsWith('http'))

const latest = {
  version,
  platform: 'windows-x64',
  file: name,
  path,
  url,
  size,
  sha256,
  publishedAt: new Date().toISOString(),
}
const dir = mkdtempSync(join(tmpdir(), 'frequency-release-'))
const tmp = join(dir, 'latest.json')
writeFileSync(tmp, JSON.stringify(latest, null, 2))
lagano('storage', 'cp', tmp, 'releases/latest.json')

// Tauri updater manifest; plugins.updater.endpoints in tauri.conf.json points here.
const update = {
  version,
  notes: process.env.RELEASE_NOTES || `Frequency ${version}`,
  pub_date: latest.publishedAt,
  platforms: {
    'windows-x86_64': { signature, url },
  },
}
const updateFile = join(dir, 'windows-x86_64.json')
writeFileSync(updateFile, JSON.stringify(update, null, 2))
lagano('storage', 'cp', updateFile, 'releases/update/windows-x86_64.json')

console.log(
  `Published ${version}\n  ${url}\n  latest.json updated\n  update/windows-x86_64.json updated`,
)
