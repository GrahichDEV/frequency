#!/usr/bin/env node
// Checks a Frequency add-on package (.zip) or an unpacked add-on folder against the
// rules Frequency applies when it installs one. No dependencies; Node 18 or newer.
//
//   node scripts/check-addon.mjs path/to/my-addon-1.0.0.zip
//   node scripts/check-addon.mjs path/to/folder --frequency 0.6.0 --platform windows-x86_64
//   node scripts/check-addon.mjs my-addon.zip --json
//
//   node scripts/check-addon.mjs my-addon.zip --run      (also starts it and tests protocol v1)
//
// Exit code 0: Frequency would install it (and, with --run, every protocol check passed).
// 1: it would refuse it, or a --run check failed (reasons printed).
// 2: wrong usage or unreadable input.
//
// This file mirrors src-tauri/src/addons/manifest.rs and package.rs, including their
// error sentences. When those change, change this file too (docs/addons-agent-spec.md
// lists the rules). It can be copied out of the repository and used on its own.

import { readFileSync, statSync, lstatSync, readdirSync, existsSync } from 'node:fs'
import { inflateRawSync } from 'node:zlib'
import { join, dirname, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

// ---- rules (manifest.rs / package.rs) ------------------------------------------

const MANIFEST_VERSION = 1
const API_VERSIONS = [1]
const KNOWN_CAPABILITIES = ['example', 'link-player', 'remote-access']
/** First Frequency version that knows each capability (for a lint warning only). */
const CAPABILITY_SINCE = { example: '0.5.0', 'link-player': '0.5.0', 'remote-access': '0.6.0' }
const PLATFORMS = ['windows-x86_64', 'windows-aarch64', 'macos-x86_64', 'macos-aarch64', 'linux-x86_64', 'linux-aarch64']
const MAX_SETTINGS = 50
const MAX_TEXT = 2000
const MAX_ZIP_BYTES = 200 * 1024 * 1024
const MAX_ENTRIES = 2000
const MAX_UNPACKED_BYTES = 1024 * 1024 * 1024
const MAX_MANIFEST_BYTES = 256 * 1024
const RESERVED = ['CON', 'PRN', 'AUX', 'NUL', 'COM1', 'COM2', 'COM3', 'COM4', 'COM5', 'COM6', 'COM7', 'COM8', 'COM9',
  'LPT1', 'LPT2', 'LPT3', 'LPT4', 'LPT5', 'LPT6', 'LPT7', 'LPT8', 'LPT9']

class Refused extends Error {}
const refuse = (message) => { throw new Refused(message) }

const utf8Length = (text) => Buffer.byteLength(text, 'utf8')
const charCount = (text) => [...text].length
const hasControl = (text) => /\p{Cc}/u.test(text)

export function validId(id) {
  return typeof id === 'string' && /^[a-z0-9][a-z0-9-]{2,39}$/.test(id)
}

/** A path inside the package: relative, forward or back slashes, no `..`, no drive. */
export function safeRelativePath(path) {
  if (path === '' || utf8Length(path) > 260 || path.includes(':') || path.includes('\0')) return false
  if (path.startsWith('/') || path.startsWith('\\')) return false
  return path.split(/[/\\]/).every((part) => part !== '' && part !== '.' && part !== '..')
}

/** The entry name as Frequency unpacks it, or null when the package must be refused. */
export function sanitizeEntryName(raw) {
  const unified = raw.replaceAll('\\', '/')
  const trimmed = unified.endsWith('/') ? unified.slice(0, -1) : unified
  if (!safeRelativePath(trimmed)) return null
  for (const part of trimmed.split('/')) {
    if (part.endsWith('.') || part.endsWith(' ') || hasControl(part) || /[<>"|?*]/.test(part)) return null
    const stem = part.split('.')[0].toUpperCase()
    if (RESERVED.includes(stem)) return null
  }
  return trimmed
}

function validSettingKey(key) {
  return key.length >= 1 && key.length <= 40 && /^[A-Za-z0-9_.-]+$/.test(key)
}

// serde's view of the raw JSON: wrong types are parse errors, like in Rust.
function parseError(detail) {
  refuse(`The add-on's manifest.json is not valid: ${detail}`)
}
function optString(object, key) {
  const value = object[key]
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') parseError(`“${key}” must be a string`)
  return value
}
function optU64(object, key) {
  const value = object[key]
  if (value === undefined || value === null) return undefined
  if (!Number.isInteger(value) || value < 0) parseError(`“${key}” must be a whole number`)
  return value
}

function text(value, name, max, required) {
  const trimmed = (value ?? '').trim()
  if (required && trimmed === '') refuse(`The add-on's manifest has no “${name}”.`)
  if (charCount(trimmed) > max || hasControl(trimmed)) refuse(`The add-on's “${name}” is too long or contains control characters.`)
  return trimmed
}

// Semantic versions, as the Rust `semver` crate reads them.
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/
export function parseSemver(value) {
  const match = SEMVER.exec(value)
  if (!match) return null
  const [major, minor, patch] = match.slice(1, 4).map(BigInt)
  return { major, minor, patch, pre: match[4] ? match[4].split('.') : [] }
}
export function compareSemver(a, b) {
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (!a.pre.length || !b.pre.length) return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i]
    const y = b.pre[i]
    if (x === undefined) return -1
    if (y === undefined) return 1
    const xn = /^\d+$/.test(x)
    const yn = /^\d+$/.test(y)
    if (xn && yn) {
      if (BigInt(x) !== BigInt(y)) return BigInt(x) < BigInt(y) ? -1 : 1
    } else if (xn !== yn) {
      return xn ? -1 : 1
    } else if (x !== y) {
      return x < y ? -1 : 1
    }
  }
  return 0
}

function fits(spec, value) {
  switch (spec.type) {
    case 'string': return typeof value === 'string' && utf8Length(value) <= MAX_TEXT
    case 'bool': return typeof value === 'boolean'
    case 'choice': return typeof value === 'string' && spec.options.some((option) => option.value === value)
    default: return false
  }
}

/** Parses and validates manifest.json bytes (manifest.rs `parse`). */
export function parseManifest(bytes, appVersion) {
  let raw
  try {
    raw = JSON.parse(bytes.toString('utf8'))
  } catch (error) {
    parseError(error.message)
  }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) parseError('expected a JSON object')

  const manifestVersion = optU64(raw, 'manifest')
  const idRaw = optString(raw, 'id')
  const nameRaw = optString(raw, 'name')
  const versionRaw = optString(raw, 'version')
  const authorRaw = optString(raw, 'author')
  const descriptionRaw = optString(raw, 'description')
  const homepageRaw = optString(raw, 'homepage')
  const minRaw = optString(raw, 'minFrequency')
  const apiRaw = optU64(raw, 'api')
  let entryRaw = raw.entry ?? undefined
  if (entryRaw !== undefined) {
    if (typeof entryRaw !== 'object' || Array.isArray(entryRaw)) parseError('“entry” must be an object')
    for (const value of Object.values(entryRaw)) if (typeof value !== 'string') parseError('“entry” values must be strings')
  }
  const capabilitiesRaw = raw.capabilities === undefined ? [] : raw.capabilities
  if (!Array.isArray(capabilitiesRaw) || capabilitiesRaw.some((c) => typeof c !== 'string')) parseError('“capabilities” must be a list of strings')
  const settingsRaw = raw.settings === undefined ? [] : raw.settings
  if (!Array.isArray(settingsRaw)) parseError('“settings” must be a list')
  const specs = settingsRaw.map((spec, index) => {
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) parseError(`setting ${index + 1} must be an object`)
    for (const key of ['key', 'type', 'label']) {
      if (typeof spec[key] !== 'string') parseError(`setting ${index + 1} needs a string “${key}”`)
    }
    if (spec.hint !== undefined && spec.hint !== null && typeof spec.hint !== 'string') parseError(`“hint” of setting ${index + 1} must be a string`)
    const options = spec.options === undefined ? [] : spec.options
    if (!Array.isArray(options)) parseError(`“options” of setting ${index + 1} must be a list`)
    for (const option of options) {
      if (option === null || typeof option !== 'object' || typeof option.value !== 'string' || typeof option.label !== 'string') {
        parseError(`each option of setting ${index + 1} needs a string “value” and “label”`)
      }
    }
    return {
      key: spec.key,
      type: spec.type,
      label: spec.label,
      hint: spec.hint ?? undefined,
      default: spec.default === undefined ? null : spec.default,
      options: options.map((option) => ({ value: option.value, label: option.label })),
    }
  })

  if (manifestVersion === undefined) refuse('The add-on\'s manifest has no “manifest” version.')
  if (manifestVersion !== MANIFEST_VERSION) {
    refuse(`This add-on uses manifest format ${manifestVersion}; this Frequency reads format ${MANIFEST_VERSION}. Update Frequency or ask for a compatible build.`)
  }

  const id = idRaw ?? ''
  if (!validId(id)) refuse(`“${id}” is not a valid add-on id (3–40 characters: lowercase letters, digits and dashes).`)
  const name = text(nameRaw, 'name', 60, true)
  const versionText = text(versionRaw, 'version', 64, true)
  if (!parseSemver(versionText)) refuse(`“${versionText}” is not a version like 1.0.0.`)
  const author = text(authorRaw, 'author', 80, false)
  const description = text(descriptionRaw, 'description', 400, false)

  let homepage = null
  const homepageText = (homepageRaw ?? '').trim()
  if (homepageText) {
    const ok = (homepageText.startsWith('https://') || homepageText.startsWith('http://')) &&
      utf8Length(homepageText) <= 300 && !/[\s\p{Cc}]/u.test(homepageText)
    if (!ok) refuse('The add-on\'s homepage must be an http(s) link.')
    homepage = homepageText
  }

  let minFrequency = null
  const minText = (minRaw ?? '').trim()
  if (minText) {
    const wanted = parseSemver(minText)
    if (!wanted) refuse(`“${minText}” in minFrequency is not a version like 0.5.0.`)
    const parsed = parseSemver(appVersion) ?? { major: 0n, minor: 0n, patch: 0n, pre: [] }
    // Pre-release tags of Frequency itself are ignored for this check.
    const current = { ...parsed, pre: [] }
    if (compareSemver(current, wanted) < 0) refuse(`${name} needs Frequency ${minText} or newer (this is ${appVersion}). Update Frequency first.`)
    minFrequency = minText
  }

  if (apiRaw === undefined) refuse('The add-on\'s manifest has no “api” version.')
  if (!API_VERSIONS.includes(apiRaw)) {
    refuse(`${name} speaks add-on protocol ${apiRaw}; this Frequency speaks ${API_VERSIONS.join(', ')}. Look for a matching version of the add-on or of Frequency.`)
  }

  const entry = entryRaw ?? {}
  if (Object.keys(entry).length === 0) refuse('The add-on\'s manifest has no “entry” program.')
  for (const [platform, path] of Object.entries(entry).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    if (utf8Length(platform) > 40 || !safeRelativePath(path)) refuse(`The add-on's entry for ${platform} is not a safe relative path.`)
  }

  const capabilities = []
  const warnings = []
  for (const capability of capabilitiesRaw) {
    if (KNOWN_CAPABILITIES.includes(capability)) {
      if (!capabilities.includes(capability)) capabilities.push(capability)
    } else {
      const shown = [...capability].filter((c) => !hasControl(c)).slice(0, 40).join('')
      warnings.push(`Asks for “${shown}”, which this version of Frequency doesn't know. That part is ignored.`)
    }
  }

  if (specs.length > MAX_SETTINGS) refuse(`The add-on declares more than ${MAX_SETTINGS} settings.`)
  const keys = new Set()
  const settings = []
  for (const spec of specs) {
    if (!validSettingKey(spec.key) || keys.has(spec.key)) refuse(`The add-on's setting key “${spec.key}” is invalid or used twice.`)
    keys.add(spec.key)
    spec.label = text(spec.label, 'label', 80, true)
    if (spec.hint !== undefined) {
      const hint = text(spec.hint, 'hint', 200, false)
      spec.hint = hint === '' ? undefined : hint
    }
    if (spec.type === 'string' || spec.type === 'bool') {
      if (spec.default === null) spec.default = spec.type === 'string' ? '' : false
      spec.options = []
    } else if (spec.type === 'choice') {
      if (spec.options.length === 0 || spec.options.length > 50) refuse(`The choice “${spec.label}” needs between 1 and 50 options.`)
      const seen = new Set()
      for (const option of spec.options) {
        if (option.value === '' || utf8Length(option.value) > 100 || seen.has(option.value)) refuse(`The choice “${spec.label}” has an empty or repeated option.`)
        seen.add(option.value)
        option.label = text(option.label, 'option label', 80, true)
      }
      if (spec.default === null) spec.default = spec.options[0].value
    } else {
      refuse(`The setting “${spec.label}” has the unknown type “${spec.type}” (use string, bool or choice).`)
    }
    if (!fits(spec, spec.default)) refuse(`The default of “${spec.label}” doesn't match its type.`)
    settings.push(spec)
  }

  return { id, name, version: versionText, author, description, homepage, minFrequency, api: apiRaw, entry, capabilities, settings, warnings }
}

// ---- reading a .zip (central directory only, plus manifest.json) ----------------

function readZip(buffer) {
  const notZip = () => refuse('This file is not a valid add-on (.zip) package.')
  const searchFrom = Math.max(0, buffer.length - 65557)
  let eocd = -1
  for (let i = buffer.length - 22; i >= searchFrom; i--) {
    if (buffer.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  }
  if (eocd < 0) notZip()
  let count = buffer.readUInt16LE(eocd + 10)
  let cdOffset = buffer.readUInt32LE(eocd + 16)
  // ZIP64 end of central directory.
  if ((count === 0xffff || cdOffset === 0xffffffff) && eocd >= 20 && buffer.readUInt32LE(eocd - 20) === 0x07064b50) {
    const zip64 = Number(buffer.readBigUInt64LE(eocd - 12))
    if (buffer.readUInt32LE(zip64) !== 0x06064b50) notZip()
    count = Number(buffer.readBigUInt64LE(zip64 + 32))
    cdOffset = Number(buffer.readBigUInt64LE(zip64 + 48))
  }
  const entries = []
  let at = cdOffset
  for (let n = 0; n < count; n++) {
    if (at + 46 > buffer.length || buffer.readUInt32LE(at) !== 0x02014b50) notZip()
    const madeBy = buffer.readUInt16LE(at + 4)
    const flags = buffer.readUInt16LE(at + 8)
    const method = buffer.readUInt16LE(at + 10)
    let compressed = buffer.readUInt32LE(at + 20)
    let size = buffer.readUInt32LE(at + 24)
    const nameLength = buffer.readUInt16LE(at + 28)
    const extraLength = buffer.readUInt16LE(at + 30)
    const commentLength = buffer.readUInt16LE(at + 32)
    const external = buffer.readUInt32LE(at + 38)
    let local = buffer.readUInt32LE(at + 42)
    const nameBytes = buffer.subarray(at + 46, at + 46 + nameLength)
    const extra = buffer.subarray(at + 46 + nameLength, at + 46 + nameLength + extraLength)
    for (let e = 0; e + 4 <= extra.length;) {
      const tag = extra.readUInt16LE(e)
      const length = extra.readUInt16LE(e + 2)
      if (tag === 0x0001) {
        let p = e + 4
        if (size === 0xffffffff) { size = Number(extra.readBigUInt64LE(p)); p += 8 }
        if (compressed === 0xffffffff) { compressed = Number(extra.readBigUInt64LE(p)); p += 8 }
        if (local === 0xffffffff) { local = Number(extra.readBigUInt64LE(p)) }
      }
      e += 4 + length
    }
    const utf8 = (flags & 0x0800) !== 0 || nameBytes.every((b) => b < 0x80)
    const name = utf8 ? nameBytes.toString('utf8') : nameBytes.toString('latin1')
    const unixMode = (madeBy >> 8) === 3 ? external >>> 16 : 0
    entries.push({
      name,
      nameIsAscii: utf8,
      isDir: name.endsWith('/') || name.endsWith('\\'),
      isSymlink: (unixMode & 0o170000) === 0o120000,
      encrypted: (flags & 1) !== 0,
      method,
      compressed,
      size,
      local,
    })
    at += 46 + nameLength + extraLength + commentLength
  }
  const read = (entry) => {
    if (entry.encrypted) refuse('The add-on package is damaged: encrypted entries are not supported.')
    const start = entry.local
    if (buffer.readUInt32LE(start) !== 0x04034b50) refuse('The add-on package is damaged: bad local header.')
    const data = start + 30 + buffer.readUInt16LE(start + 26) + buffer.readUInt16LE(start + 28)
    const raw = buffer.subarray(data, data + entry.compressed)
    if (entry.method === 0) return raw
    if (entry.method === 8) return inflateRawSync(raw)
    refuse(`The add-on package is damaged: compression method ${entry.method} is not supported (use Deflate or Stored).`)
  }
  return { entries, read }
}

function readFolder(root) {
  const entries = []
  const walk = (dir) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name)
      const rel = relative(root, full).split(sep).join('/')
      const stat = lstatSync(full)
      if (stat.isSymbolicLink()) entries.push({ name: rel, isDir: false, isSymlink: true, size: 0, nameIsAscii: true })
      else if (stat.isDirectory()) { entries.push({ name: `${rel}/`, isDir: true, isSymlink: false, size: 0, nameIsAscii: true }); walk(full) }
      else entries.push({ name: rel, isDir: false, isSymlink: false, size: stat.size, nameIsAscii: true, full })
    }
  }
  walk(root)
  return { entries, read: (entry) => readFileSync(entry.full) }
}

// ---- the package check (package.rs `inspect` + `extract`) ----------------------

export function checkPackage(path, { frequency, platform }) {
  const notes = []
  const isFolder = statSync(path).isDirectory()
  let archive
  if (isFolder) {
    archive = readFolder(path)
    notes.push('Folder mode: the .zip size limit (200 MB) is not checked. Check the final .zip too.')
  } else {
    if (statSync(path).size > MAX_ZIP_BYTES) refuse('This add-on file is larger than 200 MB, which Frequency doesn\'t accept.')
    archive = readZip(readFileSync(path))
  }
  const { entries } = archive
  if (entries.length > MAX_ENTRIES) refuse(`This add-on has more than ${MAX_ENTRIES} files, which Frequency doesn't accept.`)

  // inspect: manifest.json at the root, valid, with a program for this platform.
  const manifestEntry = entries.find((entry) => entry.name === 'manifest.json')
  if (!manifestEntry) {
    const nested = entries.find((entry) => entry.name.replaceAll('\\', '/').endsWith('/manifest.json'))
    refuse('This .zip is not an add-on: manifest.json is missing at its root.' +
      (nested ? ` (Found “${nested.name}”: zip the folder's contents, not the folder.)` : ''))
  }
  if (manifestEntry.size > MAX_MANIFEST_BYTES) refuse('The add-on\'s manifest.json is too large.')
  const manifest = parseManifest(archive.read(manifestEntry), frequency)
  const programRaw = manifest.entry[platform]
  if (programRaw === undefined) refuse(`${manifest.name} doesn't include a version for this PC (${platform}).`)
  const program = programRaw.replaceAll('\\', '/')
  if (!entries.some((entry) => entry.name.replaceAll('\\', '/') === program)) {
    refuse(`The add-on's program “${program}” is missing from the package.`)
  }

  // extract: every entry name, links, repeats (Windows ignores case), unpacked size.
  let budget = MAX_UNPACKED_BYTES
  const files = new Set()
  for (const entry of entries) {
    if (!entry.nameIsAscii) notes.push(`“${entry.name}” has a non-UTF-8 name; Frequency may read it differently. Use ASCII names.`)
    if (entry.isSymlink) refuse(`The add-on package contains a link (“${entry.name}”), which isn't allowed.`)
    const relativeName = sanitizeEntryName(entry.name)
    if (relativeName === null) refuse(`The add-on package contains an unsafe file name (“${entry.name}”).`)
    if (entry.isDir) continue
    const folded = relativeName.toLowerCase()
    if (files.has(folded)) refuse(`Could not unpack “${relativeName}” (repeated or invalid name?)`)
    files.add(folded)
    if (entry.size > budget) refuse('The add-on unpacks to more than 1 GB, which Frequency doesn\'t accept.')
    budget -= entry.size
  }

  // Lint: things Frequency accepts but that are probably mistakes.
  if (!programRaw.toLowerCase().endsWith('.exe') && platform.startsWith('windows')) {
    notes.push(`The Windows entry “${programRaw}” is not an .exe. Frequency starts it directly; ship a real executable.`)
  }
  for (const capability of manifest.capabilities) {
    const since = parseSemver(CAPABILITY_SINCE[capability])
    const min = manifest.minFrequency ? parseSemver(manifest.minFrequency) : null
    if (!min || compareSemver(min, since) < 0) {
      notes.push(`“${capability}” needs Frequency ${CAPABILITY_SINCE[capability]}; set "minFrequency": "${CAPABILITY_SINCE[capability]}" or newer.`)
    }
  }
  for (const key of Object.keys(manifest.entry)) {
    if (!PLATFORMS.includes(key)) notes.push(`Unknown entry platform “${key}” (known: ${PLATFORMS.join(', ')}).`)
  }
  return { manifest, program, notes, archive, isFolder }
}

// ---- --run: start the add-on the way Frequency does and test protocol v1 ---------

/** The ready line, as mod.rs `parse_ready` reads it. Returns the port or throws. */
export function parseReady(line, api) {
  let value
  try {
    value = JSON.parse(line.trim())
  } catch {
    throw new Error('The add-on printed something other than its ready line.')
  }
  if (value?.ready !== true) throw new Error('The add-on\'s first line didn\'t say it was ready.')
  if (value.api !== api) throw new Error(`The add-on reported a different protocol version than its manifest (${api}).`)
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) throw new Error('The add-on\'s ready line has no valid port.')
  return value.port
}

function effectiveSettings(manifest) {
  return Object.fromEntries(manifest.settings.map((spec) => [spec.key, spec.default]))
}

async function runChecks(target, manifest, archive, isFolder, options) {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs')
  const { tmpdir, networkInterfaces } = await import('node:os')
  const { spawn } = await import('node:child_process')
  const { randomBytes } = await import('node:crypto')
  const net = await import('node:net')

  const temp = mkdtempSync(join(tmpdir(), `check-addon-${manifest.id}-`))
  let installDir = resolve(target)
  if (!isFolder) {
    installDir = join(temp, 'install')
    mkdirSync(installDir)
    for (const entry of archive.entries) {
      const rel = sanitizeEntryName(entry.name)
      const path = join(installDir, ...rel.split('/'))
      if (entry.isDir) { mkdirSync(path, { recursive: true }); continue }
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, archive.read(entry))
    }
  }
  const dataDir = join(temp, 'addons-data', manifest.id)
  const libraryDir = join(temp, 'library')
  mkdirSync(dataDir, { recursive: true })
  mkdirSync(libraryDir, { recursive: true })

  const token = randomBytes(32).toString('base64url')
  const settings = effectiveSettings(manifest)
  const program = join(installDir, ...manifest.entry[options.platform].split(/[/\\]/))
  const env = { ...process.env }
  delete env.FREQUENCY_YTDLP
  delete env.FREQUENCY_FFMPEG
  Object.assign(env, {
    FREQUENCY_ADDON_ID: manifest.id,
    FREQUENCY_ADDON_TOKEN: token,
    FREQUENCY_ADDON_DATA: dataDir,
    FREQUENCY_ADDON_SETTINGS: JSON.stringify(settings),
    FREQUENCY_LIBRARY_DIR: libraryDir,
    FREQUENCY_VERSION: options.frequency,
    FREQUENCY_ADDON_API: String(manifest.api),
  })

  const results = []
  const pass = (name) => { results.push({ ok: true, name }); console.log(`  pass  ${name}`) }
  const fail = (name, why) => { results.push({ ok: false, name, why }); console.log(`  FAIL  ${name}: ${why}`) }
  const note = (text) => console.log(`  note  ${text}`)

  console.log(`Starting ${program}`)
  const child = spawn(program, [], { cwd: installDir, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  const stderr = []
  let exited = null
  const exitedPromise = new Promise((resolve) => child.on('exit', (code, signal) => { exited = { code, signal }; resolve() }))
  let spawnError = null
  child.on('error', (error) => { spawnError = error })
  let buffered = ''
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => stderr.push(...chunk.split(/\r?\n/).filter(Boolean)))
  child.stdout.setEncoding('utf8')
  const firstLine = new Promise((resolve) => {
    child.stdout.on('data', (chunk) => {
      buffered += chunk
      let index
      while ((index = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, index).replace(/\r$/, '')
        buffered = buffered.slice(index + 1)
        if (line.trim() !== '') { resolve(line); return }
      }
    })
    child.stdout.on('end', () => resolve(null))
  })
  const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), 10000))

  const stop = () => { if (exited === null) child.kill() }
  try {
    const started = Date.now()
    const line = await Promise.race([firstLine, timeout])
    if (line === 'timeout') throw new Error('No ready line within 10 seconds (Frequency gives up after 10 s).')
    if (line === null) throw new Error(spawnError ? `Could not start it: ${spawnError.message}` : 'The add-on stopped right after starting.')
    const port = parseReady(line, manifest.api)
    pass(`ready line after ${Date.now() - started} ms: ${line.trim()}`)

    const base = `http://127.0.0.1:${port}`
    const call = async (method, path, { auth = `Bearer ${token}`, body } = {}) => {
      const headers = { Accept: 'application/json' }
      if (auth !== null) headers.Authorization = auth
      if (body !== undefined) headers['Content-Type'] = 'application/json'
      const response = await fetch(base + path, { method, headers, body: body === undefined ? undefined : JSON.stringify(body), redirect: 'manual', signal: AbortSignal.timeout(15000) })
      const text = await response.text()
      let json
      try { json = text.trim() === '' ? null : JSON.parse(text) } catch { json = undefined }
      return { status: response.status, headers: response.headers, text, json }
    }
    const check = async (name, work) => {
      try {
        const why = await work()
        if (why) fail(name, why)
        else pass(name)
      } catch (error) {
        fail(name, error.message)
      }
    }

    await check('GET /v1/health without a token answers 401', async () => {
      const r = await call('GET', '/v1/health', { auth: null })
      return r.status === 401 ? null : `got ${r.status}`
    })
    await check('GET /v1/health with a wrong token answers 401', async () => {
      const r = await call('GET', '/v1/health', { auth: `Bearer ${token.slice(0, -1)}x` })
      return r.status === 401 ? null : `got ${r.status}`
    })
    await check('a 401 carries {"error": "..."}', async () => {
      const r = await call('GET', '/v1/health', { auth: null })
      return typeof r.json?.error === 'string' ? null : `body was ${r.text.slice(0, 120)}`
    })
    await check('GET /v1/health answers {"ok": true, "version"}', async () => {
      const r = await call('GET', '/v1/health')
      if (r.status !== 200) return `got ${r.status}`
      if (r.json?.ok !== true) return `body was ${r.text.slice(0, 120)}`
      if (r.json.version !== manifest.version) note(`health reports version ${JSON.stringify(r.json.version)}, manifest says ${manifest.version}`)
      return null
    })
    await check('POST /v1/settings with the full settings object answers 2xx JSON', async () => {
      const r = await call('POST', '/v1/settings', { body: settings })
      if (r.status < 200 || r.status > 299) return `got ${r.status} ${r.text.slice(0, 120)}`
      return r.json === undefined ? 'the answer is not JSON' : null
    })
    await check('an unknown /v1/ route answers non-2xx', async () => {
      const r = await call('GET', '/v1/no-such-route-here')
      return r.status >= 200 && r.status < 300 ? `got ${r.status}` : null
    })

    if (manifest.capabilities.includes('example')) {
      await check('example: GET /v1/hello answers {"message": "<text>"}', async () => {
        const r = await call('GET', '/v1/hello')
        if (r.status !== 200) return `got ${r.status}`
        return typeof r.json?.message === 'string' ? null : `body was ${r.text.slice(0, 120)}`
      })
    }
    if (manifest.capabilities.includes('link-player')) {
      await check('link-player: GET /v1/link/items answers {"items": [...]} with valid items', async () => {
        const r = await call('GET', '/v1/link/items')
        if (r.status !== 200) return `got ${r.status}`
        if (!Array.isArray(r.json?.items)) return `body was ${r.text.slice(0, 120)}`
        for (const item of r.json.items) {
          if (typeof item?.id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(item.id)) return `bad item id ${JSON.stringify(item?.id)}`
          if (typeof item.url !== 'string' || typeof item.title !== 'string' || typeof item.available !== 'boolean') return `item ${item.id} lacks url/title/available`
        }
        if (r.json.items.length === 0) note('the list is empty, so item shapes were not checked')
        return null
      })
    }
    if (manifest.capabilities.includes('remote-access')) {
      await check('remote-access: POST /v1/remote/phone with nulls answers 2xx', async () => {
        const r = await call('POST', '/v1/remote/phone', { body: { url: null, key: null } })
        return r.status >= 200 && r.status < 300 ? null : `got ${r.status} ${r.text.slice(0, 120)}`
      })
      await check('remote-access: GET /v1/remote/pairing answers {"uri", "online", "phones"} or an error', async () => {
        const r = await call('GET', '/v1/remote/pairing')
        if (r.status < 200 || r.status > 299) { note(`pairing answered ${r.status} (fine while it isn't ready)`); return null }
        if (typeof r.json?.uri !== 'string' || !Array.isArray(r.json?.phones)) return `body was ${r.text.slice(0, 120)}`
        return null
      })
    }

    // Bound to loopback only? Try the same port on a LAN address.
    const lan = Object.values(networkInterfaces()).flat().find((a) => a && a.family === 'IPv4' && !a.internal)
    if (lan) {
      await check(`listens on 127.0.0.1 only (not reachable on ${lan.address})`, () => new Promise((resolve) => {
        const socket = net.connect({ host: lan.address, port, timeout: 1500 })
        socket.on('connect', () => { socket.destroy(); resolve('reachable from the network: bind 127.0.0.1, not 0.0.0.0') })
        socket.on('timeout', () => { socket.destroy(); resolve(null) })
        socket.on('error', () => resolve(null))
      }))
    }

    await check('POST /v1/shutdown answers 2xx and the process exits within 2 seconds', async () => {
      const r = await call('POST', '/v1/shutdown').catch(() => ({ status: 0 }))
      const done = await Promise.race([exitedPromise.then(() => true), new Promise((resolve) => setTimeout(() => resolve(false), 2000))])
      if (r.status < 200 || r.status > 299) return `got ${r.status}`
      return done ? null : 'still running after 2 s (Frequency would kill it)'
    })
  } catch (error) {
    fail('start', error.message)
  } finally {
    stop()
    await Promise.race([exitedPromise, new Promise((resolve) => setTimeout(resolve, 2000))])
    if (stderr.length) {
      console.log('  stderr (Frequency shows the last lines in Settings when the add-on fails):')
      for (const line of stderr.slice(-12)) console.log(`    ${line}`)
    }
    try { rmSync(temp, { recursive: true, force: true }) } catch { /* the OS may still hold a file */ }
  }
  return results.every((result) => result.ok)
}

// ---- command line ----------------------------------------------------------------

function defaultFrequencyVersion() {
  try {
    const here = dirname(fileURLToPath(import.meta.url))
    const pkg = join(here, '..', 'package.json')
    if (existsSync(pkg)) {
      const parsed = JSON.parse(readFileSync(pkg, 'utf8'))
      if (parsed.name === 'frequency' && parseSemver(parsed.version ?? '')) return parsed.version
    }
  } catch {
    // fall through
  }
  return '0.6.0'
}

const USAGE = `Usage: node check-addon.mjs <package.zip | folder> [options]

  --frequency <version>   Frequency version to check against (default: ${defaultFrequencyVersion()})
  --platform <key>        entry key to check (default: windows-x86_64)
  --run                   also start the program like Frequency does and test protocol v1
  --json                  print the result of the static check as JSON`

async function main(argv) {
  const args = argv.slice(2)
  const options = { frequency: defaultFrequencyVersion(), platform: 'windows-x86_64', json: false, run: false }
  const targets = []
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    if (arg === '--frequency') options.frequency = args[++i]
    else if (arg === '--platform') options.platform = args[++i]
    else if (arg === '--json') options.json = true
    else if (arg === '--run') options.run = true
    else if (arg === '-h' || arg === '--help') { console.log(USAGE); return 0 }
    else targets.push(arg)
  }
  const target = targets[0]
  if (targets.length !== 1 || !options.frequency || !options.platform) {
    console.error(USAGE)
    return 2
  }
  if (!existsSync(target)) {
    console.error(`Not found: ${target}`)
    return 2
  }
  let checked
  try {
    checked = checkPackage(target, options)
  } catch (error) {
    if (!(error instanceof Refused)) {
      console.error(`Could not check ${target}: ${error.message}`)
      return 2
    }
    if (options.json) console.log(JSON.stringify({ ok: false, error: error.message }, null, 2))
    else console.log(`REFUSED: ${error.message}`)
    return 1
  }
  const { manifest, program, notes, archive, isFolder } = checked
  if (options.json) {
    console.log(JSON.stringify({ ok: true, manifest, program, notes }, null, 2))
  } else {
    console.log(`OK: ${manifest.name} ${manifest.version} (id “${manifest.id}”, api ${manifest.api}) would install on Frequency ${options.frequency}, ${options.platform}.`)
    console.log(`    program: ${program}`)
    console.log(`    capabilities: ${manifest.capabilities.join(', ') || '(none)'}`)
    console.log(`    settings: ${manifest.settings.map((s) => `${s.key} (${s.type})`).join(', ') || '(none)'}`)
    for (const warning of manifest.warnings) console.log(`Warning (shown in Frequency): ${warning}`)
    for (const note of notes) console.log(`Note: ${note}`)
  }
  if (!options.run) return 0
  console.log('')
  const passed = await runChecks(target, manifest, archive, isFolder, options)
  console.log(passed ? 'RUN OK: every protocol check passed.' : 'RUN FAILED: see the FAIL lines above.')
  return passed ? 0 : 1
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await main(process.argv)
}
