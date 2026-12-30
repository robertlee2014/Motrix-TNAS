#!/usr/bin/env node
/**
 * Build the TOS 7 Deb package for Motrix.
 *
 * The package is assembled from an already staged Server application (see
 * `pnpm run stage:server`) plus a checksum-pinned Node.js runtime. No
 * dependency is downloaded at install time: every runtime artifact is
 * embedded in the .deb.
 *
 * The layout follows the TOS 7 Deb single-package specification: the payload
 * lives under `usr/local/<appid>/` and the platform metadata
 * (config.ini / <appid>.lang / images/icons/<appid>.svg) is read from that
 * same path inside data.tar.
 *
 * Usage:
 *   node scripts/build-tos-package.mjs --platform x86_64
 *   node scripts/build-tos-package.mjs --platform aarch64
 */

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { verifyServerPackage } from './verify-server-package.mjs'
import { verifyTosAbi } from './verify-tos-abi.mjs'
import { verifyTosPackage } from './verify-tos-package.mjs'
import { langDisplayName } from './lib/tos-lang.mjs'
import { sanitizePayload } from './sanitize-tos-payload.mjs'

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, '..')
const PACKAGING_DIR = path.join(REPOSITORY_ROOT, 'packaging/tos')

/** dpkg architecture names for the two TOS target platforms. */
const DPKG_ARCHITECTURES = {
  x86_64: 'amd64',
  aarch64: 'arm64',
}

/** Node.js release architecture for each TOS target platform. */
const NODE_ARCHITECTURES = {
  x86_64: 'x64',
  aarch64: 'arm64',
}

/** Staged Server target for each TOS target platform. */
const SERVER_TARGETS = {
  x86_64: { arch: 'x64', libc: 'gnu' },
  aarch64: { arch: 'arm64', libc: 'gnu' },
}

/** ELF e_machine values for the supported Node.js architectures. */
const ELF_MACHINES = { x64: 62, arm64: 183 }

/**
 * File types whose CRLF line endings break the target system. A CRLF in a
 * shell script yields "bad interpreter", and a CRLF in a systemd unit or an
 * INI-style file makes the parser fail.
 */
const LF_EXTENSIONS = new Set([
  '.sh',
  '.py',
  '.ini',
  '.lang',
  '.service',
  '.conf',
  '.env',
])

/** Files without an extension that still require LF line endings. */
const LF_EXACT_NAMES = new Set([
  'control',
  'preinst',
  'postinst',
  'prerm',
  'postrm',
])

const sha256 = (data) => createHash('sha256').update(data).digest('hex')
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { stdio: 'inherit', ...options })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(`${path.basename(command)} failed (${result.status})`)
}

/**
 * Replace the document title of the bundled web interface.
 *
 * The title is part of the upstream `index.html`, which the fork leaves
 * untouched. The packaged web interface is a copy of the staged renderer, so
 * the title is rewritten in that copy only: the upstream source tree keeps
 * producing the stock document, and a later upstream merge cannot conflict
 * with this change.
 */
export function rewriteWebUiTitle(html, title) {
  if (!title) return html
  const replaced = html.replace(
    /<title>[\s\S]*?<\/title>/i,
    `<title>${title}</title>`
  )
  if (replaced === html)
    throw new Error('the web interface has no <title> element to rewrite')
  return replaced
}

/**
 * Make the bundled web UI start in the language of the browser instead of
 * the hard-coded English default.
 *
 * The upstream renderer initialises i18next with `lng: DEFAULT_LOCALE` where
 * DEFAULT_LOCALE is `en-US`. Web builds skip `bootstrapRendererLocale()`, and
 * the unlock page mounts before `LanguageSync` can read the saved setting, so
 * on a TOS device the first screen is always English even when the stored
 * preference (or the NAS UI language) is Chinese.
 *
 * We do not touch upstream sources. The compiled renderer is a copy inside the
 * package payload, so we patch that copy at pack time. After minification the
 * default and fallback locale share one variable, emitted as
 * `Lr=`en-US`,Rr=Lr`; the variable name is not stable across builds, so the
 * rewrite matches the *shape* and keeps the two variables tied together.
 *
 * Only zh/en are mapped here because those are the two locales bundled
 * synchronously; any other language still falls back to English at startup
 * and is corrected by LanguageSync once the app is unlocked.
 */
export function patchWebUiDefaultLocale(script) {
  const followBrowser =
    '(()=>{try{return String(navigator.language||"").toLowerCase().startsWith("zh")?"zh-CN":"en-US"}catch{return"en-US"}})()'
  // Idempotent: an already-patched bundle carries the browser-language IIFE.
  if (script.includes(followBrowser)) return script
  const pattern = /(\w+)=`en-US`,(\w+)=\1/g
  const count = [...script.matchAll(pattern)].length
  if (count !== 1)
    throw new Error(
      `expected exactly one default-locale definition in the web bundle, ` +
        `found ${count}`
    )
  return script.replace(pattern, `$1=${followBrowser},$2=$1`)
}

/**
 * Point the document's `lang` attribute at the browser language as well.
 * Kept in sync with patchWebUiDefaultLocale so the semantic language and the
 * i18next language agree from the first frame.
 */
export function patchWebUiHtmlLocale(html) {
  if (!html.includes('<html lang="en-US">')) return html
  return html.replace('<html lang="en-US">', '<html lang="">')
}

function toLf(buffer) {
  return Buffer.from(
    buffer.toString('binary').replace(/\r\n/g, '\n'),
    'binary'
  )
}

/**
 * Rewrite CRLF line endings to LF in the files the target system parses.
 *
 * Only the packaging-owned files are rewritten. The staged Server payload is
 * verified as a unit and must not diverge from the artifact that was
 * verified, so it is never touched.
 */
export async function normalizeLineEndings(root, { exactNames = [] } = {}) {
  const exact = new Set([...LF_EXACT_NAMES, ...exactNames])
  const changed = []

  const normalizeFile = async (file, displayRoot) => {
    const extension = path.extname(file)
    if (!LF_EXTENSIONS.has(extension) && !exact.has(path.basename(file)))
      return
    const original = await readFile(file)
    const normalized = toLf(original)
    if (normalized.equals(original)) return
    await writeFile(file, normalized)
    changed.push(path.relative(displayRoot, file))
  }

  const info = await stat(root).catch(() => undefined)
  if (info?.isFile()) {
    await normalizeFile(root, path.dirname(root))
    return changed
  }

  const walk = async (directory) => {
    const entries = await readdir(directory, { withFileTypes: true })
    entries.sort((left, right) => left.name.localeCompare(right.name))
    for (const entry of entries) {
      const entryPath = path.join(directory, entry.name)
      if (entry.isDirectory()) {
        await walk(entryPath)
        continue
      }
      if (!entry.isFile()) continue
      await normalizeFile(entryPath, root)
    }
  }
  await walk(root)
  return changed
}

/** Verify the ELF machine code so a foreign architecture never ships. */
async function verifyElfArchitecture(file, expectedMachine) {
  const info = await stat(file)
  if (!info.isFile()) throw new Error(`Not a regular file: ${file}`)
  if (!(info.mode & 0o111)) throw new Error(`Not executable: ${file}`)
  const handle = await open(file, 'r')
  try {
    const header = Buffer.alloc(20)
    const { bytesRead } = await handle.read(header, 0, 20, 0)
    if (bytesRead < 20) throw new Error(`Truncated ELF header: ${file}`)
    const isElf = header
      .subarray(0, 6)
      .equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]))
    if (!isElf) throw new Error(`Not a little-endian ELF file: ${file}`)
    if (header.readUInt16LE(18) !== expectedMachine)
      throw new Error(`Unexpected ELF machine code in ${file}`)
  } finally {
    await handle.close()
  }
}

/** Download a pinned artifact and refuse to continue unless it matches. */
async function lockedDownload(asset, directory) {
  if (
    !asset ||
    !/^[a-f0-9]{64}$/.test(asset.sha256) ||
    !asset.url.startsWith('https://')
  )
    throw new Error('Invalid TOS runtime download lock')
  await mkdir(directory, { recursive: true })
  const destination = path.join(
    directory,
    `${asset.sha256}-${path.basename(new URL(asset.url).pathname)}`
  )
  const existing = await readFile(destination).catch(() => undefined)
  if (existing && sha256(existing) === asset.sha256) return destination
  const response = await fetch(asset.url, {
    signal: AbortSignal.timeout(300_000),
  })
  if (!response.ok)
    throw new Error(`Download failed (${response.status}): ${asset.url}`)
  const bytes = Buffer.from(await response.arrayBuffer())
  if (sha256(bytes) !== asset.sha256)
    throw new Error(`Checksum mismatch: ${asset.url}`)
  const temporary = `${destination}.${process.pid}.tmp`
  await writeFile(temporary, bytes, { flag: 'wx' })
  await rename(temporary, destination)
  return destination
}

/**
 * Rewrite the Debian control fields that depend on the build target.
 *
 * The version follows config.ini so the App Center and dpkg never disagree,
 * and the architecture must match the binaries the package carries.
 */
export function specializeControl(control, { version, platform }) {
  if (!/^Version:.*$/m.test(control))
    throw new Error('DEBIAN/control has no Version field')
  if (!/^Architecture:.*$/m.test(control))
    throw new Error('DEBIAN/control has no Architecture field')
  const architecture = DPKG_ARCHITECTURES[platform]
  if (!architecture)
    throw new Error(`No Debian architecture for platform ${platform}`)
  const specialized = control
    .replace(/^Version:.*$/m, `Version: ${version}`)
    .replace(/^Architecture:.*$/m, `Architecture: ${architecture}`)
  if (!/^Version:\s*\S+$/m.test(specialized))
    throw new Error('DEBIAN/control Version could not be set')
  if (!/^Architecture:\s*(amd64|arm64)$/m.test(specialized))
    throw new Error('DEBIAN/control Architecture is not a Debian architecture')
  return specialized
}

/**
 * Assemble the Deb payload.
 *
 * Returns the output directory, which contains DEBIAN/ and usr/local/<appid>/.
 */
export async function prepareTosProject({
  appDir,
  outputDir,
  platform,
  nodeArchive,
  lock,
}) {
  const source = path.resolve(appDir)
  const output = path.resolve(outputDir)
  const relative = path.relative(source, output)
  const reverse = path.relative(output, REPOSITORY_ROOT)
  if (
    !relative.startsWith(`..${path.sep}`) ||
    reverse === '' ||
    !reverse.startsWith(`..${path.sep}`)
  )
    throw new Error('Output must not overlap the app or source checkout')
  if (await stat(output).catch(() => undefined))
    throw new Error(
      'TOS output already exists; choose a fresh output directory'
    )

  const target = SERVER_TARGETS[platform]
  if (!target) throw new Error(`Unsupported TOS platform: ${platform}`)

  const config = JSON.parse(
    await readFile(path.join(PACKAGING_DIR, 'config.ini'), 'utf8')
  )
  const appid = config.id
  if (!appid || !/^[a-z0-9][a-z0-9-]*$/.test(appid))
    throw new Error(`Invalid TOS application id: ${appid}`)
  // The display name drives both the platform metadata and the browser tab
  // title, so the two can never drift apart.
  const langContent = await readFile(
    path.join(PACKAGING_DIR, `${appid}.lang`),
    'utf8'
  )
  const webUiTitle = langDisplayName(langContent)
  if (appid.startsWith('tos'))
    throw new Error('The "tos" prefix is reserved by the TOS platform')
  if (config.application_type !== 'deb')
    throw new Error('config.ini application_type must be "deb"')
  if ('type' in config && 'open_path' in config)
    throw new Error('config.ini must not set both "type" and "open_path"')
  // The "platform" field names the TOS target architecture and is rewritten
  // per build below, so the checked-in value only records the default.

  await verifyServerPackage({
    appDir: source,
    platform: 'linux',
    arch: target.arch,
    libc: target.libc,
  })

  await mkdir(path.dirname(output), { recursive: true })
  const temporary = await mkdtemp(path.join(path.dirname(output), '.tos-'))
  try {
    const staging = path.join(temporary, 'staging')
    const payload = path.join(staging, 'usr/local', appid)
    await mkdir(path.join(staging, 'DEBIAN'), { recursive: true })
    await mkdir(path.join(payload, 'bin'), { recursive: true })
    await mkdir(path.join(payload, 'init.d'), { recursive: true })
    await mkdir(path.join(payload, 'nginx'), { recursive: true })
    await mkdir(path.join(payload, 'images/icons'), { recursive: true })
    await mkdir(path.join(payload, 'depends/node/bin'), { recursive: true })
    await mkdir(path.join(payload, 'depends/server'), { recursive: true })

    // --- Platform metadata and static payload ---------------------------
    await cp(
      path.join(PACKAGING_DIR, 'config.ini'),
      path.join(payload, 'config.ini')
    )
    // The TOS target architecture is a property of the build, not of the
    // repository, so it is written into the packaged metadata here.
    await writeFile(
      path.join(payload, 'config.ini'),
      `${JSON.stringify({ ...config, platform }, null, 2)}\n`
    )
    await cp(
      path.join(PACKAGING_DIR, `${appid}.lang`),
      path.join(payload, `${appid}.lang`)
    )
    await cp(
      path.join(PACKAGING_DIR, 'images/icons', `${appid}.svg`),
      path.join(payload, 'images/icons', `${appid}.svg`)
    )
    await cp(
      path.join(PACKAGING_DIR, 'init.d', `${appid}.service`),
      path.join(payload, 'init.d', `${appid}.service`)
    )
    await cp(
      path.join(PACKAGING_DIR, 'nginx', `${appid}.conf`),
      path.join(payload, 'nginx', `${appid}.conf`)
    )
    await cp(
      path.join(PACKAGING_DIR, `${appid}.env`),
      path.join(payload, `${appid}.env`)
    )
    await cp(
      path.join(PACKAGING_DIR, 'bin', appid),
      path.join(payload, 'bin', appid)
    )
    await chmod(path.join(payload, 'bin', appid), 0o755)
    await cp(
      path.join(PACKAGING_DIR, 'bin', 'ensure-nginx-route'),
      path.join(payload, 'bin', 'ensure-nginx-route')
    )
    await chmod(path.join(payload, 'bin', 'ensure-nginx-route'), 0o755)

    // --- Server application ---------------------------------------------
    await cp(source, path.join(payload, 'depends/server'), {
      recursive: true,
      dereference: true,
    })

    // Every bundled executable must match the build target. The upstream
    // Server verification only inspects ".node" addons, so the engine and the
    // filesystem helper are checked here.
    for (const relative of [
      'bin/aria2c',
      'bin/motrix-finalize-fs',
    ]) {
      const file = path.join(payload, 'depends/server', relative)
      if (!(await stat(file).catch(() => undefined)))
        throw new Error(`The staged Server payload is missing ${relative}`)
      await verifyElfArchitecture(file, ELF_MACHINES[target.arch])
    }

    // --- Bundled Node.js runtime ----------------------------------------
    const nodeArch = NODE_ARCHITECTURES[platform]
    const archive =
      nodeArchive ??
      (await lockedDownload(
        lock.node[nodeArch],
        path.join(REPOSITORY_ROOT, 'node_modules/.cache/tos')
      ))
    if (sha256(await readFile(archive)) !== lock.node[nodeArch].sha256)
      throw new Error('Node archive checksum mismatch')
    const nodeRuntime = path.join(payload, 'depends/node')
    const prefix = `node-v${lock.nodeVersion}-linux-${nodeArch}`
    // Only the runtime binary and its licence are extracted: the official
    // Linux build of Node.js is self-contained.
    run('tar', [
      '-xJf',
      archive,
      '--strip-components=1',
      '-C',
      nodeRuntime,
      `${prefix}/bin/node`,
      `${prefix}/LICENSE`,
    ])
    const nodeBinary = path.join(nodeRuntime, 'bin/node')
    await chmod(nodeBinary, 0o755)
    await verifyElfArchitecture(nodeBinary, ELF_MACHINES[nodeArch])
    if (sha256(await readFile(nodeBinary)) !== lock.node[nodeArch].binarySha256)
      throw new Error('Bundled Node.js binary checksum mismatch')

    // --- Frontend archive ------------------------------------------------
    // The web interface is shipped twice: as the webui.bz2 archive that the
    // platform extracts into the application root, and as the renderer
    // directory that the server actually serves. Both copies are renamed so
    // the browser tab shows the distribution name, and both are copies
    // inside the package payload, so the upstream source tree is untouched.
    const rendererDir = path.join(source, 'dist/renderer-web')
    if (!(await stat(rendererDir).catch(() => undefined)))
      throw new Error(`Staged renderer is missing: ${rendererDir}`)
    const payloadRendererDir = path.join(
      payload,
      'depends/server/dist/renderer-web'
    )
    for (const target of [rendererDir, payloadRendererDir]) {
      const indexPath = path.join(target, 'index.html')
      const indexBytes = await readFile(indexPath).catch(() => undefined)
      if (!indexBytes) continue
      await writeFile(
        indexPath,
        patchWebUiHtmlLocale(
          rewriteWebUiTitle(indexBytes.toString('utf8'), webUiTitle)
        )
      )
      // Patch the compiled i18next default so the first screen (including the
      // pre-auth unlock page) follows the browser language. The bundle name is
      // content-hashed, so discover it rather than hard-coding it.
      const assetsDir = path.join(target, 'assets')
      const bundles = (await readdir(assetsDir).catch(() => [])).filter(
        (name) => /^app-root-.*\.js$/.test(name)
      )
      if (bundles.length === 0)
        throw new Error(`no app-root bundle found in ${assetsDir}`)
      for (const name of bundles) {
        const bundlePath = path.join(assetsDir, name)
        await writeFile(
          bundlePath,
          patchWebUiDefaultLocale(await readFile(bundlePath, 'utf8'))
        )
      }
    }
    run('tar', [
      '-cjf',
      path.join(payload, 'webui.bz2'),
      '--owner=0',
      '--group=0',
      '--numeric-owner',
      '-C',
      rendererDir,
      '.',
    ])
    // Strip build-account traces inherited from staged binaries (Rust panic
    // paths) and confirm the webui archive headers are root-owned.
    await sanitizePayload(payload)

    // --- DEBIAN metadata -------------------------------------------------
    await cp(
      path.join(PACKAGING_DIR, 'DEBIAN/control'),
      path.join(staging, 'DEBIAN/control')
    )
    for (const script of ['preinst', 'postinst', 'prerm', 'postrm']) {
      await cp(
        path.join(PACKAGING_DIR, `DEBIAN/${script}`),
        path.join(staging, `DEBIAN/${script}`)
      )
      await chmod(path.join(staging, `DEBIAN/${script}`), 0o755)
    }

    // Keep the Debian package version aligned with config.ini so the App
    // Center and dpkg never disagree about the installed version, and set the
    // architecture to match the build target. A package that declares amd64
    // while carrying arm64 binaries is refused by dpkg on the device.
    const controlPath = path.join(staging, 'DEBIAN/control')
    const control = await readFile(controlPath, 'utf8')
    await writeFile(
      controlPath,
      specializeControl(control, {
        version: config.version,
        platform,
      })
    )

    // --- Line endings ----------------------------------------------------
    // Only the packaging-owned files are rewritten. The staged Server payload
    // is verified as a unit and must not diverge from the artifact that was
    // verified, so it is excluded. The launcher has no file extension and is
    // therefore listed explicitly.
    const normalized = await normalizeLineEndings(path.join(staging, 'DEBIAN'))
    for (const relative of [
      'config.ini',
      `${appid}.lang`,
      `${appid}.env`,
      'init.d',
      'nginx',
      'images',
      'bin',
    ]) {
      normalized.push(
        ...(await normalizeLineEndings(path.join(payload, relative), {
          exactNames: [appid],
        }))
      )
    }

    // --- Permission hardening --------------------------------------------
    // dpkg-deb refuses a group- or world-writable control directory.
    await chmod(path.join(staging, 'DEBIAN'), 0o755)
    await chmod(controlPath, 0o644)

    await rename(temporary, output)
    return {
      output,
      staging: path.join(output, 'staging'),
      appid,
      platform,
      config,
      normalized,
    }
  } catch (error) {
    await rm(temporary, { recursive: true, force: true })
    throw error
  }
}

/** Build the .deb from a prepared staging tree. */
export async function buildTosDeb({ outputDir, platform }) {
  const staging = path.join(outputDir, 'staging')
  const config = JSON.parse(
    await readFile(path.join(PACKAGING_DIR, 'config.ini'), 'utf8')
  )
  const appid = config.id
  const debPath = path.join(outputDir, `${appid}_${platform}.deb`)
  run('dpkg-deb', ['--build', '--root-owner-group', staging, debPath])
  const bytes = await readFile(debPath)
  await writeFile(
    `${debPath}.sha256`,
    `${sha256(bytes)}  ${path.basename(debPath)}\n`
  )
  return { debPath, architecture: DPKG_ARCHITECTURES[platform] }
}

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== '--'),
    options: {
      'app-dir': { type: 'string', default: 'dist/server-app' },
      'output-dir': { type: 'string' },
      platform: { type: 'string', default: 'x86_64' },
      arch: { type: 'string' },
      'node-archive': { type: 'string' },
      'stage-only': { type: 'boolean', default: false },
    },
  })
  const platform = values.platform
  const expectedArch = NODE_ARCHITECTURES[platform]
  if (!expectedArch) throw new Error(`Unsupported TOS platform: ${platform}`)
  if (values.arch && values.arch !== expectedArch)
    throw new Error(
      `--arch ${values.arch} does not match --platform ${platform} (${expectedArch})`
    )

  const lock = JSON.parse(
    await readFile(
      path.join(REPOSITORY_ROOT, 'scripts/tos-runtime.lock.json'),
      'utf8'
    )
  )
  const outputDir =
    values['output-dir'] ??
    path.join(REPOSITORY_ROOT, 'release/tos', platform)

  const prepared = await prepareTosProject({
    appDir: values['app-dir'],
    outputDir,
    platform,
    nodeArchive: values['node-archive'],
    lock,
  })

  // The staged payload must run on the TOS 7 userland. This check is the
  // last gate before a package is assembled: a binary built against a newer
  // glibc would install cleanly and then fail to start on the device.
  const abi = await verifyTosAbi({ appDir: prepared.staging, platform })
  if (abi.errors.length > 0)
    throw new Error(
      `TOS ABI verification failed:\n  - ${abi.errors.join('\n  - ')}`
    )
  for (const warning of abi.warnings) console.warn(`WARN  ${warning}`)

  if (values['stage-only']) {
    console.log(`Prepared TOS staging tree at ${prepared.staging}`)
    return prepared
  }
  const built = await buildTosDeb({ outputDir: prepared.output, platform })
  await verifyTosPackage({
    debPath: built.debPath,
    appid: prepared.appid,
    platform,
  })
  console.log(`Built and verified ${built.debPath}`)
  return built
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
