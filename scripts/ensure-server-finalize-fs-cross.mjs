#!/usr/bin/env node
/**
 * Cross-compile the filesystem helper for a non-host architecture.
 *
 * The upstream `packages/finalize-fs/build.mjs` accepts `--platform` and
 * `--arch`, so the Rust build itself is target aware. What it does not handle
 * is the host linker: Cargo drives the system `cc`, and the system linker
 * rejects the target specific flags that Rust emits for a foreign
 * architecture. The build fails with
 *
 *   ld.bfd: unrecognized option '--fix-cortex-a53-843419'
 *
 * The Rust toolchain already ships a linker that understands every target it
 * can compile for. Pointing Cargo at it removes the host toolchain from the
 * equation entirely, so no cross compiler has to be installed.
 *
 * The upstream build script is left untouched: this helper only sets the
 * environment for it and verifies the result.
 *
 * Usage:
 *   node scripts/ensure-server-finalize-fs-cross.mjs \
 *     --platform linux --arch arm64
 */

import { spawnSync } from 'node:child_process'
import { access, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const REPOSITORY_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..'
)

/** Rust target triples for the architectures the TOS package supports. */
const RUST_TARGETS = {
  'linux-arm64': 'aarch64-unknown-linux-musl',
  'linux-x64': 'x86_64-unknown-linux-musl',
}

/** ELF e_machine values used to verify the produced binary. */
const ELF_MACHINES = { arm64: 183, x64: 62 }

function parseArgs(argv) {
  const out = {}
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]
    if (token === '--') continue
    if (token !== '--platform' && token !== '--arch') {
      throw new Error(`unknown flag: ${token}`)
    }
    const value = argv[index + 1]
    if (!value || value.startsWith('--')) {
      throw new Error(`${token} requires a value`)
    }
    out[token.slice(2)] = value
    index += 1
  }
  return out
}

/** Locate the rust-lld that ships with the installed Rust toolchain. */
async function findRustLld() {
  const toolchainsRoot = path.join(
    process.env.HOME ?? process.env.USERPROFILE ?? '',
    '.rustup',
    'toolchains'
  )
  let entries = []
  try {
    entries = await readdir(toolchainsRoot)
  } catch {
    return undefined
  }
  // The toolchain directory is named after the Rust target triple
  // (for example x86_64-unknown-linux-gnu), which does not match the Node
  // platform and architecture names. The linker therefore has to be searched
  // for rather than derived.
  const candidates = []
  for (const entry of entries) {
    const binRoot = path.join(toolchainsRoot, entry, 'lib', 'rustlib')
    let targets = []
    try {
      targets = await readdir(binRoot)
    } catch {
      continue
    }
    for (const target of targets) {
      candidates.push(
        path.join(binRoot, target, 'bin', 'rust-lld'),
        path.join(binRoot, target, 'bin', 'rust-lld.exe')
      )
    }
  }
  for (const candidate of candidates) {
    const info = await stat(candidate).catch(() => undefined)
    if (info?.isFile()) return candidate
  }
  return undefined
}

/** Read the e_machine field of a little-endian 64-bit ELF file. */
function elfMachine(bytes) {
  if (
    bytes.length < 20 ||
    !bytes
      .subarray(0, 6)
      .equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]))
  )
    return undefined
  return bytes.readUInt16LE(18)
}

const args = parseArgs(process.argv.slice(2))
const key = `${args.platform ?? 'linux'}-${args.arch ?? process.arch}`
const rustTarget = RUST_TARGETS[key]
if (!rustTarget) throw new Error(`unsupported cross target: ${key}`)

const hostKey = `${process.platform}-${process.arch}`
if (hostKey === key) {
  // A native build needs no cross linker; the upstream script handles it.
  process.stdout.write(
    `[finalize-fs-cross] ${key} matches the host, no cross linker needed\n`
  )
  process.exit(0)
}

const linker = await findRustLld()
if (!linker) {
  throw new Error(
    'rust-lld was not found in the installed Rust toolchains; ' +
      'install Rust with the musl target (rustup target add ' +
      `${rustTarget}) and retry`
  )
}

const env = {
  ...process.env,
  // Cargo derives the linker variable name from the target triple.
  [`CARGO_TARGET_${rustTarget.replaceAll('-', '_').toUpperCase()}_LINKER`]:
    linker,
}

process.stdout.write(
  `[finalize-fs-cross] building ${key} with ${rustTarget}\n` +
    `[finalize-fs-cross] linker: ${linker}\n`
)

const result = spawnSync(
  process.execPath,
  [
    path.join(REPOSITORY_ROOT, 'packages', 'finalize-fs', 'build.mjs'),
    '--platform',
    args.platform ?? 'linux',
    '--arch',
    args.arch ?? process.arch,
  ],
  { cwd: REPOSITORY_ROOT, env, stdio: 'inherit' }
)
if (result.error) throw result.error
if (result.status !== 0) {
  throw new Error(
    `finalize-fs cross build failed with exit code ${result.status}`
  )
}

const binary =
  args.platform === 'win32'
    ? 'motrix-finalize-fs.exe'
    : 'motrix-finalize-fs'
const output = path.join(
  REPOSITORY_ROOT,
  'packages',
  'finalize-fs',
  'dist',
  key,
  binary
)
await access(output)

const expected = ELF_MACHINES[args.arch]
if (expected) {
  const { readFile } = await import('node:fs/promises')
  const machine = elfMachine(await readFile(output))
  if (machine !== expected) {
    throw new Error(
      `${binary} targets ELF machine ${machine}, expected ${expected}`
    )
  }
  process.stdout.write(
    `[finalize-fs-cross] verified ${binary} machine ${machine}\n`
  )
}
