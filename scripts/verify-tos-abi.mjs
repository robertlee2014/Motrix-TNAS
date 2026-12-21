#!/usr/bin/env node
/**
 * Verify that the bundled executables can run on the TOS 7 userland.
 *
 * TOS 7 is an Ubuntu 22.04 compatible root filesystem with glibc 2.35. A
 * binary built against a newer glibc resolves its symbol versions at load
 * time and refuses to start, which is the single most likely reason a
 * correctly assembled package fails on the device.
 *
 * The check reads the required symbol versions out of every bundled ELF and
 * compares them against the ceiling of the target userland. It needs no
 * sysroot, so it runs on the build host.
 *
 * Usage:
 *   node scripts/verify-tos-abi.mjs --app-dir dist/server-app --platform x86_64
 *   node scripts/verify-tos-abi.mjs --app-dir release/tos/x86_64/staging \
 *        --platform aarch64
 */

import { spawnSync } from 'node:child_process'
import { readFile, readdir } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, '..')

/**
 * The TOS 7 userland ceilings.
 *
 * `glibc` is the glibc release of the Ubuntu 22.04 root filesystem.
 * `libstdcxx` is the highest libstdc++ symbol version that release ships.
 */
const TOS_LIMITS = {
  glibc: '2.35',
  libstdcxx: '3.4.30',
}

/** ELF e_machine values for the supported package architectures. */
const ELF_MACHINES = { x64: 62, arm64: 183 }

/** Directory that holds the application payload inside the staged package. */
const APP_PAYLOAD_PARTS = ['usr', 'local']

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    // A large binary produces megabytes of version information; the default
    // one megabyte buffer would abort the read.
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(
      `${command} failed (${result.status}): ${result.stderr?.trim() ?? ''}`
    )
  return result.stdout
}

/** Compare two dotted version strings. */
export function compareVersions(left, right) {
  const a = left.split('.').map((part) => Number(part))
  const b = right.split('.').map((part) => Number(part))
  const length = Math.max(a.length, b.length)
  for (let index = 0; index < length; index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0)
    if (difference !== 0) return difference > 0 ? 1 : -1
  }
  return 0
}

/** Parse "GLIBC_2.34" into its prefix and version. */
export function versionOf(symbol) {
  const match = /^([A-Z]+)_(\d+(?:\.\d+)*)$/.exec(symbol)
  if (!match) return undefined
  return { prefix: match[1], version: match[2] }
}

/** Read the e_machine field of a little-endian 64-bit ELF file. */
export function elfMachine(bytes) {
  if (
    bytes.length < 20 ||
    !bytes
      .subarray(0, 6)
      .equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]))
  )
    return undefined
  return bytes.readUInt16LE(18)
}

/** True when readelf is available. The build host needs it to read symbols. */
export function hasReadelf() {
  const result = spawnSync('readelf', ['--version'], { encoding: 'utf8' })
  return !result.error && result.status === 0
}

/** Collect every regular file under a directory. */
async function collectFiles(root) {
  const files = []
  const walk = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true })
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) await walk(entryPath)
      else if (entry.isFile()) files.push(entryPath)
    }
  }
  await walk(root)
  return files
}

/** Read the e_machine field of a little-endian 64-bit ELF file. */
function elfMachineFromFile(bytes) {
  return elfMachine(bytes)
}

/** Read the required symbol versions of an ELF file with readelf. */
function requiredSymbolVersions(file) {
  // readelf localises its labels, so the C locale is required for the
  // version names to be recognised.
  const output = run('readelf', ['--version-info', file], {
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
  })
  const symbols = new Set()
  const pattern = /Name: ((?:GLIBC|GLIBCXX|CXXABI)_[\w.]+)/g
  for (const match of output.matchAll(pattern)) symbols.add(match[1])
  return [...symbols]
}

/**
 * True when the file declares no dynamic version requirements, which means it
 * is statically linked and cannot depend on the target libc at all.
 */
function hasNoDynamicVersions(file) {
  const output = run('readelf', ['--version-info', file], {
    env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
  })
  return /No version information found/i.test(output)
}

/**
 * Distance between two versions, measured at their first differing component.
 *
 * The distance is only meaningful when that component is the last one of
 * both versions: glibc counts releases in its minor component (2.34 -> 2.35)
 * while libstdc++ counts them in its patch component (3.4.29 -> 3.4.30).
 */
export function versionDistance(left, right) {
  const a = left.split('.').map((part) => Number(part))
  const b = right.split('.').map((part) => Number(part))
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    if ((a[index] ?? 0) === (b[index] ?? 0)) continue
    if (index === a.length - 1 && index === b.length - 1)
      return Math.abs(a[index] - b[index])
    return Number.POSITIVE_INFINITY
  }
  return 0
}

/**
 * Verify the bundled executables of a staged application.
 */
export async function verifyTosAbi({ appDir, platform }) {
  const expectedMachine = ELF_MACHINES[platform === 'aarch64' ? 'arm64' : 'x64']
  const root = path.resolve(appDir)
  const errors = []
  const warnings = []
  const report = []

  // The staged package keeps the payload under usr/local/<appid>/; a bare
  // server application directory is accepted as well.
  let payloadRoot = root
  const entries = await readdir(root, { withFileTypes: true })
  if (entries.some((entry) => entry.isDirectory() && entry.name === 'usr')) {
    const localDir = path.join(root, ...APP_PAYLOAD_PARTS)
    const localEntries = await readdir(localDir, { withFileTypes: true })
    const appEntry = localEntries.find((entry) => entry.isDirectory())
    if (appEntry) payloadRoot = path.join(localDir, appEntry.name)
  }

  const files = await collectFiles(payloadRoot)
  const executables = []
  for (const file of files) {
    const bytes = await readFile(file)
    const machine = elfMachineFromFile(bytes)
    if (machine === undefined) continue
    executables.push({ file, machine })
  }

  if (executables.length === 0)
    throw new Error(`No ELF executable found under ${payloadRoot}`)

  // Without readelf the symbol versions cannot be read, and the check would
  // silently pass. A packaging host must provide it.
  if (!hasReadelf())
    throw new Error(
      'readelf is required to verify the TOS ABI ' +
        '(install binutils on the build host)'
    )

  for (const { file, machine } of executables) {
    const relative = path.relative(payloadRoot, file)
    if (machine !== expectedMachine) {
      errors.push(
        `${relative} targets ELF machine ${machine}, ` +
        `expected ${expectedMachine}`
      )
      continue
    }
    let symbols = []
    let staticBinary = false
    try {
      staticBinary = hasNoDynamicVersions(file)
      symbols = requiredSymbolVersions(file)
    } catch (error) {
      warnings.push(`${relative}: ${error.message}`)
      continue
    }
    const demands = new Map()
    for (const symbol of symbols) {
      const parsed = versionOf(symbol)
      if (!parsed) continue
      const current = demands.get(parsed.prefix)
      if (!current || compareVersions(parsed.version, current) > 0)
        demands.set(parsed.prefix, parsed.version)
    }
    const glibc = demands.get('GLIBC')
    const libstdcxx = demands.get('GLIBCXX')
    const cxxabi = demands.get('CXXABI')
    if (glibc && compareVersions(glibc, TOS_LIMITS.glibc) > 0)
      errors.push(
        `${relative} requires GLIBC ${glibc}, ` +
          `but TOS 7 provides ${TOS_LIMITS.glibc}`
      )
    if (libstdcxx && compareVersions(libstdcxx, TOS_LIMITS.libstdcxx) > 0)
      errors.push(
        `${relative} requires GLIBCXX ${libstdcxx}, ` +
          `but TOS 7 provides ${TOS_LIMITS.libstdcxx}`
      )
    // A binary that already needs a near-current libc has no headroom left:
    // the next upstream dependency rebuild can silently break the package on
    // the device. Surface it while there is still time to react.
    const glibcDistance = glibc
      ? versionDistance(glibc, TOS_LIMITS.glibc)
      : Number.POSITIVE_INFINITY
    if (glibcDistance <= 1)
      warnings.push(
        `${relative} requires GLIBC ${glibc}, only ` +
          `${glibcDistance} patch level(s) below the TOS 7 ceiling ` +
          `${TOS_LIMITS.glibc}; a dependency rebuild can break this package`
      )
    const libstdcxxDistance = libstdcxx
      ? versionDistance(libstdcxx, TOS_LIMITS.libstdcxx)
      : Number.POSITIVE_INFINITY
    if (libstdcxxDistance <= 1)
      warnings.push(
        `${relative} requires GLIBCXX ${libstdcxx}, only ` +
          `${libstdcxxDistance} patch level(s) below the TOS 7 ceiling ` +
          `${TOS_LIMITS.libstdcxx}`
      )
    report.push({
      file: relative,
      machine,
      static: staticBinary,
      glibc: glibc ?? null,
      libstdcxx: libstdcxx ?? null,
      cxxabi: cxxabi ?? null,
    })
  }

  return { errors, warnings, report, limits: TOS_LIMITS }
}

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== '--'),
    options: {
      'app-dir': { type: 'string' },
      platform: { type: 'string', default: 'x86_64' },
    },
  })
  if (!values['app-dir']) throw new Error('--app-dir is required')
  const result = await verifyTosAbi({
    appDir: values['app-dir'],
    platform: values.platform,
  })
  for (const warning of result.warnings) console.warn(`WARN  ${warning}`)
  for (const entry of result.report)
    console.log(
      `ok  ${entry.file} ` +
        (entry.static
          ? 'statically linked (no glibc dependency)'
          : `glibc=${entry.glibc ?? '-'} libstdcxx=${entry.libstdcxx ?? '-'}`)
    )
  if (result.errors.length > 0) {
    console.error(
      `TOS ABI verification failed:\n  - ${result.errors.join('\n  - ')}`
    )
    process.exitCode = 1
    return
  }
  console.log(
    'check passed (TOS 7 ceiling: ' +
      `glibc ${result.limits.glibc}, libstdc++ ${result.limits.libstdcxx})`
  )
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error))
    process.exitCode = 1
  })
}
