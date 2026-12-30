#!/usr/bin/env node
/**
 * Verify a built TOS 7 Deb package against the platform specification.
 *
 * The checks mirror the automated validation the TOS platform performs when a
 * version is submitted (Developer Agent API 6.5.2 / 6.5.4) plus the manual
 * review requirements of Development Guide Chapter 16. Running them locally
 * keeps a rejected submission from ever reaching the review queue.
 */

import { spawnSync } from 'node:child_process'
import { mkdtemp, readFile, readdir, rm, stat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { langDisplayName, parseLang } from './lib/tos-lang.mjs'

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, '..')

/** The 26 language sections the App Center recognises. */
const REQUIRED_LANGUAGES = [
  'zh-cn',
  'zh-hk',
  'en-us',
  'ko-kr',
  'ja-jp',
  'de-de',
  'fr-fr',
  'it-it',
  'es-es',
  'hu-hu',
  'pl-pl',
  'tr-tr',
  'ru-ru',
  'pt-pt',
  'cs-cz',
  'da-dk',
  'nl-nl',
  'nb-no',
  'sv-se',
  'el-gr',
  'ro-ro',
  'th-th',
  'vi-vn',
  'id-id',
  'ar-sa',
  'he-il',
]

/** The 14 sections the automated validation actually enforces. */
const ENFORCED_LANGUAGES = REQUIRED_LANGUAGES.slice(0, 14)

/** Icon limits enforced by the platform. */
const ICON_MAX_BYTES = 50 * 1024
const ICON_MAX_START_TAGS = 50

/** Icons must not contain these elements. */
const FORBIDDEN_ICON_TAGS = [
  'script',
  'foreignObject',
  'iframe',
  'object',
  'embed',
]

/** Reserved generic identifiers that must not be used as an application id. */
const RESERVED_ID_WORDS = [
  'docker',
  'bin',
  'var',
  'api',
  'usr',
  'root',
  'admin',
  'system',
  'service',
]

/** Reserved ports the TOS platform keeps for itself. */
const RESERVED_PORTS = new Set([
  22, 80, 443, 445, 3306, 5050, 5432, 6379, 8096, 8181, 8443, 9000, 9090,
])

function runOrThrow(command, args) {
  const result = spawnSync(command, args, { encoding: 'utf8' })
  if (result.error) throw result.error
  if (result.status !== 0)
    throw new Error(
      `${command} ${args.join(' ')} failed: ` +
        `${result.stderr?.trim() ?? result.status}`
    )
  return result.stdout
}

/**
 * Extract the payload and the control metadata of a Deb package.
 *
 * The package is unpacked to a temporary directory instead of being streamed:
 * the server payload is far larger than a pipe buffer, and reading the files
 * from disk keeps the checks simple and exact.
 */
async function extractPackage(debPath) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tos-verify-'))
  const dataRoot = path.join(root, 'data')
  const controlRoot = path.join(root, 'control')
  try {
    runOrThrow('dpkg-deb', ['--extract', debPath, dataRoot])
    runOrThrow('dpkg-deb', ['--control', debPath, controlRoot])
    return { root, dataRoot, controlRoot }
  } catch (error) {
    await rm(root, { recursive: true, force: true })
    throw error
  }
}

async function readIfPresent(file) {
  return readFile(file).catch(() => undefined)
}

/**
 * Read the document title of the bundled web interface.
 *
 * The web interface is shipped as a bzip2-compressed tar archive. The system
 * tar reads it directly, which avoids pulling in a bzip2 dependency.
 */
async function readWebUiTitle(archive) {
  const info = await fileInfo(archive)
  if (!info?.isFile()) return undefined
  const result = spawnSync(
    'tar',
    // The options are spelled out separately: "-xOf" makes GNU tar read the
    // archive name as the argument of a different option. The archive path
    // may also carry a Windows drive letter, which tar would otherwise read
    // as a remote host separator.
    [
      '--force-local',
      '-x',
      '--to-stdout',
      '-f',
      archive,
      './index.html',
    ],
    { encoding: 'utf8', maxBuffer: 4 * 1024 * 1024 }
  )
  if (result.error || result.status !== 0) return undefined
  const title = /<title>([\s\S]*?)<\/title>/i.exec(result.stdout)
  return title ? title[1].trim() : undefined
}

/** Stat a file, returning undefined when it does not exist. */
async function fileInfo(file) {
  return stat(file).catch(() => undefined)
}

/** ELF e_machine values for the supported package architectures. */
const ELF_MACHINES = { x64: 62, arm64: 183 }

/**
 * Read the ELF e_machine field of a little-endian 64-bit executable.
 * Returns undefined when the bytes are not such an executable.
 */
export function detectElfMachine(bytes) {
  if (bytes.length < 20) return undefined
  if (
    !bytes
      .subarray(0, 6)
      .equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1]))
  )
    return undefined
  return bytes.readUInt16LE(18)
}

function hasCrlf(buffer) {
  return buffer.includes('\r\n')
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

/**
 * Verify an extracted Deb package.
 *
 * `payloadRoot` is the `usr/local/<appid>/` directory of the extracted
 * payload and `controlRoot` is the extracted `DEBIAN/` directory. Splitting
 * the checks from the extraction keeps them runnable against a plain
 * directory tree, which is what the packaging tests exercise.
 */
export async function verifyTosPayload({
  payloadRoot,
  controlRoot,
  appid,
  platform,
}) {
  const errors = []
  const warnings = []
  const fail = (message) => errors.push(message)
  const warn = (message) => warnings.push(message)

  const expectedArch = platform === 'aarch64' ? 'arm64' : 'amd64'

  // --- Package structure ------------------------------------------------
  const requiredMembers = [
    'config.ini',
    `${appid}.lang`,
    `images/icons/${appid}.svg`,
    `bin/${appid}`,
    `init.d/${appid}.service`,
    `nginx/${appid}.conf`,
    'webui.bz2',
    'depends/node/bin/node',
    'depends/server/dist/server/index.mjs',
  ]
  for (const member of requiredMembers) {
    const info = await fileInfo(path.join(payloadRoot, member))
    if (!info) fail(`missing payload member: usr/local/${appid}/${member}`)
    else if (!info.isFile()) fail(`payload member is not a file: ${member}`)
  }
  for (const script of ['control', 'preinst', 'postinst', 'prerm', 'postrm']) {
    const info = await fileInfo(path.join(controlRoot, script))
    if (!info) fail(`missing DEBIAN/${script}`)
  }

  // --- Line endings -----------------------------------------------------
  // Only text files are checked: a bundled executable legitimately contains
  // carriage-return bytes in its data.
  const textMembers = [
    'config.ini',
    `${appid}.lang`,
    `init.d/${appid}.service`,
    `nginx/${appid}.conf`,
    `bin/${appid}`,
    ...['preinst', 'postinst', 'prerm', 'postrm'].map(
      (name) => `DEBIAN/${name}`
    ),
  ]
  for (const member of textMembers) {
    const file = member.startsWith('DEBIAN/')
      ? path.join(controlRoot, member.slice('DEBIAN/'.length))
      : path.join(payloadRoot, member)
    const bytes = await readIfPresent(file)
    if (bytes && hasCrlf(bytes))
      fail(`${member} must use LF line endings`)
  }

  // --- config.ini -------------------------------------------------------
  const configBytes = await readIfPresent(path.join(payloadRoot, 'config.ini'))
  if (!configBytes) {
    fail('config.ini could not be read from the package payload')
  } else {
    let config
    try {
      config = JSON.parse(configBytes.toString('utf8'))
    } catch (error) {
      fail(`config.ini is not valid JSON: ${error.message}`)
      config = undefined
    }
    if (config) {
      const requiredFields = [
        'id',
        'icon',
        'publisher',
        'exec',
        'version',
        'help',
        'category',
        'platform',
        'application_type',
        'user',
      ]
      for (const field of requiredFields) {
        const value = config[field]
        const empty =
          value === undefined ||
          value === null ||
          value === '' ||
          (Array.isArray(value) && value.length === 0)
        if (empty) fail(`config.ini is missing required field: ${field}`)
      }
      if (config.id !== appid)
        fail(
          `config.ini id (${config.id}) does not match the package id (${appid})`
        )
      if (config.platform !== platform)
        fail(
          `config.ini platform (${config.platform}) does not match ${platform}`
        )
      if (config.application_type !== 'deb')
        fail('config.ini application_type must be "deb"')
      if ('type' in config && 'open_path' in config)
        fail('config.ini must not set both "type" and "open_path"')
      if (config.id?.startsWith('tos'))
        fail('config.ini id must not start with the reserved "tos" prefix')
      if (config.icon !== `/images/icons/${appid}.svg`)
        fail(`config.ini icon must be /images/icons/${appid}.svg`)
      if (config.package !== appid)
        fail('config.ini package must match the Debian package name')
      if (config.user !== appid)
        fail('config.ini user must match the service account')
      // A path is either a full URL using the ${ip} placeholder (port mode) or
      // a platform route such as /<app_id>/ resolved by the nginx fragment
      // installed in conf.d (route mode).
      if (
        config.path &&
        !config.path.includes('${ip}') &&
        !/^\/[a-zA-Z0-9_/-]*\/$/.test(config.path)
      )
        fail(
          'config.ini path must use the ${ip} placeholder or be a /<route>/ path'
        )
      if (Array.isArray(config.category) && config.category.length > 3)
        fail('config.ini may declare at most 3 categories')
      if (config.version && !/^\d+(\.\d+){0,2}$/.test(config.version))
        warn(`config.ini version ${config.version} is not purely numeric`)
      const port = Number(/(?::|\/)(\d+)\s*$/.exec(config.path ?? '')?.[1])
      if (Number.isInteger(port) && RESERVED_PORTS.has(port))
        fail(`config.ini path uses the reserved port ${port}`)
      for (const reserved of RESERVED_ID_WORDS) {
        if (config.id === reserved)
          fail(`config.ini id must not be the reserved word "${reserved}"`)
      }
    }
  }

  // --- Language file ----------------------------------------------------
  const langBytes = await readIfPresent(path.join(payloadRoot, `${appid}.lang`))
  if (!langBytes) {
    fail('language file could not be read from the package payload')
  } else {
    if (langBytes[0] === 0xef && langBytes[1] === 0xbb && langBytes[2] === 0xbf)
      fail('language file must not start with a UTF-8 BOM')
    const sections = parseLang(langBytes.toString('utf8'))
    for (const language of ENFORCED_LANGUAGES) {
      if (!sections.has(language))
        fail(`language file is missing the required section: ${language}`)
    }
    for (const language of REQUIRED_LANGUAGES) {
      const section = sections.get(language)
      if (!section) {
        warn(`language file does not cover: ${language}`)
        continue
      }
      for (const field of ['name', 'auth', 'descript']) {
        const value = (section[field] ?? '').trim()
        if (!value) fail(`language section ${language} has an empty ${field}`)
        else if (!/[A-Za-z0-9\u00C0-\uFFFF]/.test(value))
          fail(`language section ${language} has a punctuation-only ${field}`)
      }
    }
  }

  // --- Device-specific path hygiene ------------------------------------
  // This package is distributed to arbitrary TNAS devices. Shipped
  // configuration, launcher, nginx and control files must stay generic:
  // volume roots are discovered at runtime from /Volume[0-9]* and the
  // platform substitutes ${ip} / <nas-ip>. A concrete volume number, LAN
  // address or build-account username would silently couple the package to
  // the author's own NAS.
  const optionalFiles = async (dir) =>
    (await fileInfo(dir))?.isDirectory() ? collectFiles(dir) : []
  const genericTextFiles = [
    path.join(payloadRoot, `${appid}.env`),
    path.join(payloadRoot, `${appid}.lang`),
    path.join(payloadRoot, 'config.ini'),
    ...(await optionalFiles(path.join(payloadRoot, 'bin'))),
    ...(await optionalFiles(path.join(payloadRoot, 'nginx'))),
    ...(await optionalFiles(controlRoot)),
  ]
  const DEVICE_SPECIFIC_PATTERNS = [
    [/\/Volume[0-9]+\b/, 'a concrete /Volume<N> path'],
    [/\b192\.168\.\d{1,3}\.\d{1,3}\b/, 'a hardcoded LAN IPv4 address'],
    [/\brobert[-_]?lee\b/i, 'a build-account username'],
  ]
  for (const file of genericTextFiles) {
    const bytes = await readIfPresent(file)
    if (!bytes) continue
    const text = bytes.toString('utf8')
    for (const [pattern, label] of DEVICE_SPECIFIC_PATTERNS) {
      if (pattern.test(text))
        fail(`${path.relative(path.dirname(payloadRoot), file)} contains ${label}`)
    }
  }

  // Build-account identity must not leak through archive metadata or Rust
  // panic paths. The "Robert Lee" publisher credit in control/config/lang is
  // intentional and is left alone by the stricter no-hyphen/no-space pattern.
  const webuiFile = path.join(payloadRoot, 'webui.bz2')
  if ((await fileInfo(webuiFile))?.isFile()) {
    const listing = spawnSync('tar', ['--force-local', '-tvf', webuiFile], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    })
    if (
      listing.status === 0 &&
      /\brobert[-_]?lee\b/i.test(listing.stdout ?? '')
    )
      fail('webui.bz2 tar headers contain the build-account name')
  }
  const helperBytes = await readIfPresent(
    path.join(payloadRoot, 'depends/server/bin/motrix-finalize-fs')
  )
  if (
    helperBytes &&
    /\brobert[-_]?lee\b/i.test(helperBytes.toString('latin1'))
  )
    fail('motrix-finalize-fs contains the build-account name')

  // --- Web interface title ----------------------------------------------
  // The browser tab shows the title of the bundled web interface. It is
  // rewritten at build time from the language file, so the two must agree.
  const webUiArchive = path.join(payloadRoot, 'webui.bz2')
  const displayName = await (async () => {
    const langBytes = await readIfPresent(
      path.join(payloadRoot, `${appid}.lang`)
    )
    if (!langBytes) return undefined
    // A failure here must not silently disable the check below, so the
    // reason is reported as a verification error instead.
    try {
      return langDisplayName(langBytes.toString('utf8'))
    } catch (error) {
      fail(`the application name could not be read: ${error.message}`)
      return undefined
    }
  })()
  if (displayName) {
    const title = await readWebUiTitle(webUiArchive)
    if (title === undefined)
      fail('the bundled web interface could not be read')
    else if (title !== displayName)
      fail(
        `the web interface title (${title}) does not match the ` +
          `application name (${displayName})`
      )
  }

  // --- Icon -------------------------------------------------------------
  const iconBytes = await readIfPresent(
    path.join(payloadRoot, 'images/icons', `${appid}.svg`)
  )
  if (!iconBytes) {
    fail('icon could not be read from the package payload')
  } else {
    if (iconBytes.length > ICON_MAX_BYTES)
      fail(`icon exceeds ${ICON_MAX_BYTES} bytes (${iconBytes.length})`)
    const icon = iconBytes.toString('utf8')
    if (!icon.includes('<svg')) fail('icon is not an SVG document')
    if (!/viewBox\s*=/.test(icon)) fail('icon has no viewBox attribute')
    const startTags = icon.match(/<[a-zA-Z]/g) ?? []
    if (startTags.length > ICON_MAX_START_TAGS)
      fail(
        `icon has ${startTags.length} start tags (limit ${ICON_MAX_START_TAGS})`
      )
    for (const tag of FORBIDDEN_ICON_TAGS) {
      if (new RegExp(`<${tag}\\b`, 'i').test(icon))
        fail(`icon must not contain a <${tag}> element`)
    }
    if (/\son[a-z]+\s*=/i.test(icon))
      fail('icon must not contain on* attributes')
    if (/<!DOCTYPE|<!ENTITY/i.test(icon))
      fail('icon must not contain XML directives')
    if (/\b(?:javascript|vbscript|file|ftp|about|blob):/i.test(icon))
      fail('icon must not reference a forbidden URL scheme')
  }

  // --- systemd unit -----------------------------------------------------
  const unitBytes = await readIfPresent(
    path.join(payloadRoot, 'init.d', `${appid}.service`)
  )
  if (!unitBytes) {
    fail('systemd unit could not be read from the package payload')
  } else {
    const unit = unitBytes.toString('utf8')
    if (!new RegExp(`^User=${appid}$`, 'm').test(unit))
      fail(`systemd unit must run as User=${appid}`)
    // The platform creates the service account but no group of the same
    // name, so a Group= directive makes systemd abort with status 216.
    if (new RegExp(`^Group=`, 'm').test(unit))
      fail('systemd unit must not set Group (the platform creates no group)')
    if (!/^ExecStart=/m.test(unit)) fail('systemd unit has no ExecStart')
    if (
      !/^ExecStartPre=\+\/usr\/local\/motrix-tnas\/bin\/ensure-nginx-route$/m.test(
        unit
      )
    )
      fail('systemd unit must restore the nginx route as root via ExecStartPre=+')
    if (!/^ProtectSystem=(strict|full)$/m.test(unit))
      fail('systemd unit must set ProtectSystem=strict or ProtectSystem=full')
    if (!/^StartLimitIntervalSec=/m.test(unit))
      fail('systemd unit must set StartLimitIntervalSec')
    if (!/^StartLimitBurst=/m.test(unit))
      fail('systemd unit must set StartLimitBurst')
    if (/^Restart=/m.test(unit))
      fail('systemd unit must not set Restart (the platform manages it)')
    if (/^RestartSec=/m.test(unit))
      fail('systemd unit must not set RestartSec (the platform manages it)')
    if (/^PrivateTmp=true$/m.test(unit))
      fail('systemd unit must not enable PrivateTmp (it breaks /var/api)')
    if (/^MemoryDenyWriteExecute=true$/m.test(unit))
      fail(
        'systemd unit must not enable MemoryDenyWriteExecute (Node.js needs it)'
      )
    if (!/^ReadWritePaths=/m.test(unit))
      fail('systemd unit must declare ReadWritePaths')
    if (!/^WantedBy=multi-user.target$/m.test(unit))
      fail('systemd unit must use WantedBy=multi-user.target')
  }

  // --- Lifecycle scripts ------------------------------------------------
  for (const script of ['preinst', 'postinst', 'prerm', 'postrm']) {
    const bytes = await readIfPresent(path.join(controlRoot, script))
    if (!bytes) continue
    const content = bytes.toString('utf8')
    if (!content.startsWith('#!/bin/bash'))
      fail(`${script} must start with the #!/bin/bash shebang`)
    // Comments are excluded: a script may document that it deliberately does
    // not create an account, and that prose is not an account operation.
    const commands = content
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n')
    if (/\b(?:apt|apt-get|yum|dnf|pacman)\s+install\b/.test(commands))
      fail(`${script} must not install packages`)
    if (/\bcurl\b|\bwget\b/.test(commands))
      fail(`${script} must not perform network operations`)
    // The platform owns the service account. An access rule is still needed
    // for the runtime directories, which is granted with an ACL entry.
    if (/\b(?:userdel|useradd|groupadd)\b/.test(commands))
      fail(`${script} must not manage system accounts (the platform owns them)`)
    if (/\bchown\b/.test(commands))
      fail(
        `${script} must not change ownership (the platform refuses it); ` +
          'grant access with setfacl instead'
      )
  }
  const preinstBytes = await readIfPresent(path.join(controlRoot, 'preinst'))
  if (preinstBytes && /rm\s+-rf/.test(preinstBytes.toString('utf8')))
    fail('preinst must not delete anything')
  const postrmBytes = await readIfPresent(path.join(controlRoot, 'postrm'))
  if (postrmBytes) {
    const postrm = postrmBytes.toString('utf8')
    // Comments are excluded: the script may document that it deliberately
    // leaves a /Volume path alone.
    const commands = postrm
      .split('\n')
      .filter((line) => !/^\s*#/.test(line))
      .join('\n')
    // The application directory is package-owned and is cleaned on purge. The
    // shared download folder holds user data and must never be touched.
    if (!new RegExp(`rm\\s+-rf[^\\n]*\\$\\{?APP_DIR`, 'm').test(commands))
      fail('postrm must remove the application directory on purge')
    if (/\/Volume/.test(commands))
      fail('postrm must never touch a /Volume path (user business data)')
  }

  // --- Default access password -------------------------------------------
  // The launcher seeds the operator token on the first start. The seeding
  // must not use the upstream MOTRIX_OPERATOR_TOKEN, because that would pin
  // the credential: the server would keep it in memory only, never write it
  // to disk, and refuse every attempt to change it.
  const envBytes = await readIfPresent(path.join(payloadRoot, `${appid}.env`))
  if (envBytes) {
    const env = envBytes.toString('utf8')
    if (/^\s*MOTRIX_OPERATOR_TOKEN\s*=/m.test(env))
      fail(
        'the environment file must not set MOTRIX_OPERATOR_TOKEN; ' +
          'it pins the access password and prevents it from being changed'
      )
    if (!/^\s*MOTRIX_TOS_DEFAULT_TOKEN\s*=\s*\S+/m.test(env))
      fail('the environment file must declare a default access password')
  }
  const launcherBytes = await readIfPresent(path.join(payloadRoot, 'bin', appid))
  if (launcherBytes) {
    const launcher = launcherBytes.toString('utf8')
    if (!launcher.includes('MOTRIX_TOS_DEFAULT_TOKEN'))
      fail('the launcher must seed the default access password')
    if (!launcher.includes('operator-token'))
      fail('the launcher must write the default access password to the token file')
    // Upstream overwrites settings.json's defaultSaveDir with
    // MOTRIX_DEFAULT_SAVE_DIR on every start when that variable is set. The
    // launcher must only seed it on first boot, never export it every time.
    if (/export MOTRIX_DEFAULT_SAVE_DIR="\$\{MOTRIX_DEFAULT_SAVE_DIR:-/.test(launcher))
      fail(
        'the launcher must not unconditionally export MOTRIX_DEFAULT_SAVE_DIR; ' +
          'that resets the download directory chosen in the Web UI on every restart'
      )
    if (
      !launcher.includes('settings.json') ||
      !launcher.includes('defaultSaveDir')
    )
      fail('the launcher must seed MOTRIX_DEFAULT_SAVE_DIR only when settings.json lacks a usable default')
  }

  // --- Persistent configuration -----------------------------------------
  // motrix-tnas.env is operator-editable (port, log level, MDXP listener).
  // DEBIAN/conffiles must NOT be used: dpkg prompts interactively on a changed
  // conffile, which breaks non-TTY TOS App Center upgrades. Instead preinst
  // backs up an edited env file and postinst restores it after unpacking.
  if (await fileInfo(path.join(controlRoot, 'conffiles')))
    fail(
      'DEBIAN/conffiles must not be used; it triggers an interactive dpkg prompt on upgrade'
    )
  const postinstBytes = await readIfPresent(
    path.join(controlRoot, 'postinst')
  )
  if (
    preinstBytes &&
    (!preinstBytes.toString('utf8').includes('env.pre-upgrade') ||
      !preinstBytes.toString('utf8').includes('env.packaged'))
  )
    fail('preinst must back up an operator-edited environment file before unpacking')
  if (
    postinstBytes &&
    (!postinstBytes.toString('utf8').includes('env.pre-upgrade') ||
      !postinstBytes.toString('utf8').includes('env.packaged'))
  )
    fail('postinst must restore an operator-edited environment file after unpacking')

  // --- Debian control ---------------------------------------------------
  const controlBytes = await readIfPresent(path.join(controlRoot, 'control'))
  if (!controlBytes) {
    fail('DEBIAN/control could not be read')
  } else {
    const control = controlBytes.toString('utf8')
    const packageField = /^Package:\s*(.+)$/m.exec(control)?.[1]?.trim()
    if (packageField !== appid)
      fail(`Debian package name (${packageField}) does not match ${appid}`)
    const architecture = /^Architecture:\s*(.+)$/m.exec(control)?.[1]?.trim()
    if (architecture !== expectedArch)
      fail(
        `Debian Architecture (${architecture}) does not match ${expectedArch}`
      )
    const version = /^Version:\s*(.+)$/m.exec(control)?.[1]?.trim()
    if (!version) fail('DEBIAN/control has no Version field')
    const description = /^Description:\s*(.+)$/m.exec(control)?.[1]
    if (!description) fail('DEBIAN/control has no Description field')
  }

  // --- Bundled runtime --------------------------------------------------
  // Windows does not report an executable bit, so the permission check only
  // applies on the platform that runs the package.
  if (process.platform !== 'win32') {
    for (const [member, label] of [
      ['depends/node/bin/node', 'the bundled Node.js runtime'],
      ['depends/server/bin/aria2c', 'the bundled aria2 engine'],
      ['bin/' + appid, 'the launcher'],
      ['bin/ensure-nginx-route', 'the nginx route guard'],
    ]) {
      const info = await fileInfo(path.join(payloadRoot, member))
      if (info && !(info.mode & 0o111)) fail(`${label} is not executable`)
    }
  }

  // --- Bundled executable architecture ----------------------------------
  // A package that carries arm64 binaries but declares amd64 is refused by
  // dpkg, and the reverse silently runs the wrong code. The upstream Server
  // verification only inspects ".node" addons, so every bundled executable is
  // checked here.
  const expectedMachine =
    ELF_MACHINES[expectedArch === 'arm64' ? 'arm64' : 'x64']
  for (const member of [
    'depends/node/bin/node',
    'depends/server/bin/aria2c',
    'depends/server/bin/motrix-finalize-fs',
  ]) {
    const file = path.join(payloadRoot, member)
    const bytes = await readIfPresent(file)
    if (!bytes) continue
    const detected = detectElfMachine(bytes)
    if (detected === undefined) {
      fail(`${member} is not a little-endian ELF executable`)
      continue
    }
    if (detected !== expectedMachine)
      fail(
        `${member} targets ELF machine ${detected}, expected ${expectedMachine}`
      )
  }

  // --- No stray privileged files ----------------------------------------
  const payloadFiles = await collectFiles(payloadRoot)
  for (const file of payloadFiles) {
    const relative = path.relative(payloadRoot, file)
    if (relative.split(path.sep).includes('node_modules')) continue
    const mode = (await stat(file)).mode
    if (mode & 0o4000) fail(`${relative} is a setuid/setgid file`)
  }

  return { errors, warnings }
}

/**
 * Verify a built .deb. Throws with every blocking problem found.
 */
export async function verifyTosPackage({ debPath, appid, platform }) {
  const { root, dataRoot, controlRoot } = await extractPackage(debPath)
  try {
    const payloadRoot = path.join(dataRoot, 'usr/local', appid)
    const result = await verifyTosPayload({
      payloadRoot,
      controlRoot,
      appid,
      platform,
    })
    if (result.errors.length > 0)
      throw new Error(
        `TOS package verification failed:\n  - ${result.errors.join('\n  - ')}`
      )
    return result
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

async function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv.filter((arg) => arg !== '--'),
    options: {
      deb: { type: 'string' },
      appid: { type: 'string', default: 'motrix-tnas' },
      platform: { type: 'string', default: 'x86_64' },
    },
  })
  if (!values.deb) throw new Error('--deb is required')
  const result = await verifyTosPackage({
    debPath: path.resolve(values.deb),
    appid: values.appid,
    platform: values.platform,
  })
  for (const warning of result.warnings) console.warn(`WARN  ${warning}`)
  console.log('check passed')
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
