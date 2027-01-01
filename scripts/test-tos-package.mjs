#!/usr/bin/env node
/**
 * Tests for the TOS 7 packaging checks.
 *
 * The checks are exercised against a synthetic package tree so they can run on
 * any platform. Each case proves that a specific platform rule is enforced:
 * a conforming tree passes, and a tree that violates one rule fails with the
 * expected message.
 *
 * Run with: node scripts/test-tos-package.mjs
 */

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmod,
  cp,
  mkdir,
  mkdtemp,
  readFile,
  readlink,
  rm,
  symlink,
  writeFile,
} from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  normalizeLineEndings,
  patchWebUiDefaultLocale,
  patchWebUiHtmlLocale,
  rewriteWebUiTitle,
  specializeControl,
} from './build-tos-package.mjs'
import {
  compareVersions,
  elfMachine,
  versionDistance,
  versionOf,
} from './verify-tos-abi.mjs'
import { verifyTosPayload } from './verify-tos-package.mjs'
import { langDisplayName } from './lib/tos-lang.mjs'
import { sanitizeBinaryPaths, sanitizeTarHeaders } from './sanitize-tos-payload.mjs'

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, '..')
const PACKAGING_DIR = path.join(REPOSITORY_ROOT, 'packaging/tos')
const APPID = 'motrix-tnas'

/**
 * Build a minimal little-endian 64-bit ELF header.
 *
 * The architecture check inspects the e_machine field, so the test fixtures
 * must carry a real header rather than placeholder bytes.
 */
function elfHeader(machine) {
  const header = Buffer.alloc(64)
  Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]).copy(header, 0)
  header.writeUInt16LE(3, 16) // e_type: ET_DYN
  header.writeUInt16LE(machine, 18) // e_machine
  header.writeUInt32LE(1, 20) // e_version
  return header
}

/** ELF e_machine values for the package architectures. */
const ELF_MACHINE = { x64: 62, arm64: 183 }

/**
 * Write the bundled web interface as a real bzip2 tar archive.
 *
 * The verification reads the document title out of this archive, so the
 * fixture has to be a genuine archive rather than a placeholder.
 */
async function writeWebUiArchive(payloadRoot, title) {
  const stage = await mkdtemp(path.join(os.tmpdir(), 'tos-webui-'))
  try {
    await writeFile(
      path.join(stage, 'index.html'),
      `<!doctype html><html><head><title>${title}</title></head></html>`
    )
    // GNU tar reads the colon in a Windows drive letter as a remote host
    // separator, so the archive is forced to stay on the local machine.
    const result = spawnSync(
      'tar',
      [
        '--force-local',
        '-cjf',
        path.join(payloadRoot, 'webui.bz2'),
        '--owner=0',
        '--group=0',
        '--numeric-owner',
        '-C',
        stage,
        '.',
      ],
      { encoding: 'utf8' }
    )
    if (result.error) throw result.error
    if (result.status !== 0)
      throw new Error(`tar failed: ${result.stderr?.trim() ?? ''}`)
  } finally {
    await rm(stage, { recursive: true, force: true })
  }
}

/** Build a conforming package tree that mirrors the real packaging output. */
async function createPackageTree({ arch = 'x64' } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tos-test-'))
  const payloadRoot = path.join(root, 'usr/local', APPID)
  const controlRoot = path.join(root, 'DEBIAN')
  await mkdir(path.join(payloadRoot, 'bin'), { recursive: true })
  await mkdir(path.join(payloadRoot, 'init.d'), { recursive: true })
  await mkdir(path.join(payloadRoot, 'nginx'), { recursive: true })
  await mkdir(path.join(payloadRoot, 'images/icons'), { recursive: true })
  await mkdir(path.join(payloadRoot, 'depends/node/bin'), { recursive: true })
  await mkdir(path.join(payloadRoot, 'depends/server/dist/server'), {
    recursive: true,
  })
  await mkdir(path.join(payloadRoot, 'depends/server/bin'), { recursive: true })
  await mkdir(controlRoot, { recursive: true })

  await cp(
    path.join(PACKAGING_DIR, 'config.ini'),
    path.join(payloadRoot, 'config.ini')
  )
  // The build specializes the metadata for the target architecture, so the
  // fixture must do the same to represent a real package.
  const config = JSON.parse(
    await readFile(path.join(payloadRoot, 'config.ini'), 'utf8')
  )
  const tosPlatform = arch === 'arm64' ? 'aarch64' : 'x86_64'
  await writeFile(
    path.join(payloadRoot, 'config.ini'),
    `${JSON.stringify({ ...config, platform: tosPlatform }, null, 2)}\n`
  )
  await cp(
    path.join(PACKAGING_DIR, `${APPID}.lang`),
    path.join(payloadRoot, `${APPID}.lang`)
  )
  await cp(
    path.join(PACKAGING_DIR, 'images/icons', `${APPID}.svg`),
    path.join(payloadRoot, 'images/icons', `${APPID}.svg`)
  )
  await cp(
    path.join(PACKAGING_DIR, 'init.d', `${APPID}.service`),
    path.join(payloadRoot, 'init.d', `${APPID}.service`)
  )
  await cp(
    path.join(PACKAGING_DIR, 'nginx', `${APPID}.conf`),
    path.join(payloadRoot, 'nginx', `${APPID}.conf`)
  )
  await cp(
    path.join(PACKAGING_DIR, 'bin', APPID),
    path.join(payloadRoot, 'bin', APPID)
  )
  await chmod(path.join(payloadRoot, 'bin', APPID), 0o755)

  for (const script of ['control', 'preinst', 'postinst', 'prerm', 'postrm'])
    await cp(
      path.join(PACKAGING_DIR, 'DEBIAN', script),
      path.join(controlRoot, script)
    )
  const control = await readFile(path.join(controlRoot, 'control'), 'utf8')
  await writeFile(
    path.join(controlRoot, 'control'),
    control.replace(
      /^Architecture:.*$/m,
      `Architecture: ${arch === 'arm64' ? 'arm64' : 'amd64'}`
    )
  )

  const langContent = await readFile(
    path.join(payloadRoot, `${APPID}.lang`),
    'utf8'
  )
  await writeWebUiArchive(payloadRoot, langDisplayName(langContent))
  await writeFile(
    path.join(payloadRoot, 'depends/node/bin/node'),
    elfHeader(ELF_MACHINE[arch])
  )
  await writeFile(
    path.join(payloadRoot, 'depends/server/dist/server/index.mjs'),
    'stub'
  )
  await writeFile(
    path.join(payloadRoot, 'depends/server/bin/aria2c'),
    elfHeader(ELF_MACHINE[arch])
  )
  await writeFile(
    path.join(payloadRoot, 'depends/server/bin/motrix-finalize-fs'),
    elfHeader(ELF_MACHINE[arch])
  )
  await chmod(path.join(payloadRoot, 'depends/node/bin/node'), 0o755)
  await chmod(path.join(payloadRoot, 'depends/server/bin/aria2c'), 0o755)

  return { root, payloadRoot, controlRoot }
}

async function check(tree, overrides = {}) {
  return verifyTosPayload({
    payloadRoot: tree.payloadRoot,
    controlRoot: tree.controlRoot,
    appid: APPID,
    platform: 'x86_64',
    ...overrides,
  })
}

/** True when the verification reported an error containing the needle. */
function hasError(result, needle) {
  return result.errors.some((error) => error.includes(needle))
}

/** Replace a payload file with new content. */
async function patch(tree, relative, content) {
  const file = path.join(tree.payloadRoot, relative)
  await writeFile(file, content)
}

const cases = []

function test(name, run) {
  cases.push({ name, run })
}

test('a conforming package tree passes', async () => {
  const tree = await createPackageTree()
  try {
    const result = await check(tree)
    assert.deepEqual(result.errors, [], 'expected no blocking problems')
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a missing webui.bz2 is reported', async () => {
  const tree = await createPackageTree()
  try {
    await rm(path.join(tree.payloadRoot, 'webui.bz2'))
    const result = await check(tree)
    assert.ok(
      result.errors.some((error) => error.includes('webui.bz2')),
      `expected a webui.bz2 error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a CRLF line ending is reported', async () => {
  const tree = await createPackageTree()
  try {
    const unit = await readFile(
      path.join(tree.payloadRoot, 'init.d', `${APPID}.service`),
      'utf8'
    )
    await patch(tree, `init.d/${APPID}.service`, unit.replace(/\n/g, '\r\n'))
    const result = await check(tree)
    assert.ok(
      result.errors.some((error) => error.includes('LF line endings')),
      `expected a line-ending error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('config.ini with both type and open_path is reported', async () => {
  const tree = await createPackageTree()
  try {
    const config = JSON.parse(
      await readFile(path.join(tree.payloadRoot, 'config.ini'), 'utf8')
    )
    config.type = 'iframe'
    await patch(tree, 'config.ini', JSON.stringify(config, null, 2))
    const result = await check(tree)
    assert.ok(
      hasError(result, 'both "type" and "open_path"'),
      `expected a mutual-exclusion error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('config.ini without a required field is reported', async () => {
  const tree = await createPackageTree()
  try {
    const config = JSON.parse(
      await readFile(path.join(tree.payloadRoot, 'config.ini'), 'utf8')
    )
    delete config.help
    await patch(tree, 'config.ini', JSON.stringify(config, null, 2))
    const result = await check(tree)
    assert.ok(
      hasError(result, 'missing required field: help'),
      `expected a missing-help error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('config.ini on a reserved port is reported', async () => {
  const tree = await createPackageTree()
  try {
    const config = JSON.parse(
      await readFile(path.join(tree.payloadRoot, 'config.ini'), 'utf8')
    )
    config.path = 'http://${ip}:8181'
    await patch(tree, 'config.ini', JSON.stringify(config, null, 2))
    const result = await check(tree)
    assert.ok(
      result.errors.some((error) => error.includes('reserved port 8181')),
      `expected a reserved-port error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('an icon containing a script element is reported', async () => {
  const tree = await createPackageTree()
  try {
    await patch(
      tree,
      `images/icons/${APPID}.svg`,
      '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">' +
        '<script>alert(1)</script></svg>'
    )
    const result = await check(tree)
    assert.ok(
      result.errors.some((error) => error.includes('<script>')),
      `expected an icon script error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a language file missing a required section is reported', async () => {
  const tree = await createPackageTree()
  try {
    const lang = await readFile(
      path.join(tree.payloadRoot, `${APPID}.lang`),
      'utf8'
    )
    await patch(
      tree,
      `${APPID}.lang`,
      lang.replace(/^\[pt-pt\][\s\S]*?(?=^\[)/m, '')
    )
    const result = await check(tree)
    assert.ok(
      result.errors.some((error) => error.includes('pt-pt')),
      `expected a missing-language error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a systemd unit with Restart= is reported', async () => {
  const tree = await createPackageTree()
  try {
    const unit = await readFile(
      path.join(tree.payloadRoot, 'init.d', `${APPID}.service`),
      'utf8'
    )
    await patch(tree, `init.d/${APPID}.service`, `${unit}\nRestart=always\n`)
    const result = await check(tree)
    assert.ok(
      result.errors.some((error) => error.includes('must not set Restart')),
      `expected a Restart error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a systemd unit with PrivateTmp=true is reported', async () => {
  const tree = await createPackageTree()
  try {
    const unit = await readFile(
      path.join(tree.payloadRoot, 'init.d', `${APPID}.service`),
      'utf8'
    )
    await patch(tree, `init.d/${APPID}.service`, `${unit}\nPrivateTmp=true\n`)
    const result = await check(tree)
    assert.ok(
      result.errors.some((error) => error.includes('PrivateTmp')),
      `expected a PrivateTmp error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a systemd unit running as root is reported', async () => {
  const tree = await createPackageTree()
  try {
    const unit = await readFile(
      path.join(tree.payloadRoot, 'init.d', `${APPID}.service`),
      'utf8'
    )
    await patch(
      tree,
      `init.d/${APPID}.service`,
      unit.replace(/^User=.*$/m, 'User=root')
    )
    const result = await check(tree)
    assert.ok(
      result.errors.some((error) => error.includes('User=')),
      `expected a User error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a lifecycle script that installs packages is reported', async () => {
  const tree = await createPackageTree()
  try {
    await writeFile(
      path.join(tree.controlRoot, 'postinst'),
      '#!/bin/bash\nset -e\napt install -y nodejs\nexit 0\n'
    )
    const result = await check(tree)
    assert.ok(
      hasError(result, 'must not install packages'),
      `expected a package-install error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a lifecycle script that creates a user is reported', async () => {
  const tree = await createPackageTree()
  try {
    await writeFile(
      path.join(tree.controlRoot, 'preinst'),
      '#!/bin/bash\nset -e\nuseradd -r motrix-tnas\nexit 0\n'
    )
    const result = await check(tree)
    assert.ok(
      hasError(result, 'must not manage system accounts'),
      `expected a user-management error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a mismatched Debian package name is reported', async () => {
  const tree = await createPackageTree()
  try {
    const control = await readFile(
      path.join(tree.controlRoot, 'control'),
      'utf8'
    )
    await writeFile(
      path.join(tree.controlRoot, 'control'),
      control.replace(/^Package:.*$/m, 'Package: something-else')
    )
    const result = await check(tree)
    assert.ok(
      result.errors.some((error) => error.includes('Debian package name')),
      `expected a package-name error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a non-executable launcher is reported', async () => {
  // Windows does not report an executable bit, so the permission rule cannot
  // be exercised on this platform.
  if (process.platform === 'win32') return
  const tree = await createPackageTree()
  try {
    await chmod(path.join(tree.payloadRoot, 'bin', APPID), 0o644)
    const result = await check(tree)
    assert.ok(
      hasError(result, 'launcher is not executable'),
      `expected a launcher-permission error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('the shipped packaging files satisfy every check', async () => {
  const tree = await createPackageTree()
  try {
    const result = await check(tree)
    assert.deepEqual(
      result.errors,
      [],
      `the shipped packaging must be conforming: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('the packaged version tracks the upstream package version', async () => {
  const upstream = JSON.parse(
    await readFile(path.join(REPOSITORY_ROOT, 'package.json'), 'utf8')
  )
  const config = JSON.parse(
    await readFile(path.join(PACKAGING_DIR, 'config.ini'), 'utf8')
  )
  const control = await readFile(
    path.join(PACKAGING_DIR, 'DEBIAN/control'),
    'utf8'
  )
  const controlVersion = /^Version:\s*(.+)$/m.exec(control)?.[1]?.trim()
  assert.equal(
    config.version,
    upstream.version,
    'config.ini version must match upstream package.json after an upstream sync'
  )
  assert.equal(
    controlVersion,
    upstream.version,
    'DEBIAN/control Version must match upstream package.json'
  )
})

test('the device-side rebuild script is runnable on the TNAS device', async () => {
  const script = path.join(
    REPOSITORY_ROOT,
    'scripts/rebuild-tos-deb-on-device.sh'
  )
  const content = await readFile(script, 'utf8')
  // A Windows checkout may carry CRLF even though the committed blob is LF.
  // The distribution guarantee comes from .gitattributes, so assert that
  // mechanism instead of the bytes of the local working copy.
  const gitattributes = await readFile(
    path.join(REPOSITORY_ROOT, '.gitattributes'),
    'utf8'
  )
  assert.ok(
    gitattributes.includes('scripts/rebuild-tos-deb-on-device.sh text eol=lf'),
    'the rebuild script must be pinned to LF in .gitattributes (CRLF breaks the shebang)'
  )
  const normalized = content.replace(/\r\n/g, '\n')
  assert.ok(
    normalized.startsWith('#!/bin/bash\n'),
    'the rebuild script must start with the bash shebang'
  )
  // The lifecycle scripts must land in DEBIAN/, not inside the payload tree:
  // dpkg only executes the scripts from the control archive.
  assert.ok(
    !normalized.includes('${PAYLOAD}/DEBIAN/'),
    'the rebuild script must not copy control scripts into the payload tree'
  )
  assert.ok(
    normalized.includes('DEBIAN/conffiles'),
    'the rebuild script must refuse a conffile (interactive dpkg prompt)'
  )
})

test('the extensionless launcher is still normalized to LF', async () => {
  const tree = await createPackageTree()
  try {
    // The launcher has no file extension, so a naive extension-based
    // normalization would leave a CRLF shebang in place and the script would
    // fail on the target with "bad interpreter".
    const launcher = await readFile(
      path.join(tree.payloadRoot, 'bin', APPID),
      'utf8'
    )
    await writeFile(
      path.join(tree.payloadRoot, 'bin', APPID),
      launcher.replace(/\n/g, '\r\n')
    )
    const normalized = await normalizeLineEndings(
      path.join(tree.payloadRoot, 'bin'),
      { exactNames: [APPID] }
    )
    assert.ok(
      normalized.includes(APPID),
      `expected the launcher to be normalized, got: ${normalized.join(', ')}`
    )
    const rewritten = await readFile(
      path.join(tree.payloadRoot, 'bin', APPID),
      'utf8'
    )
    assert.ok(!rewritten.includes('\r\n'), 'the launcher must use LF endings')
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a single file can be normalized directly', async () => {
  const tree = await createPackageTree()
  try {
    // The build normalizes individual metadata files, so the helper must
    // accept a file path and not only a directory.
    const configPath = path.join(tree.payloadRoot, 'config.ini')
    const original = await readFile(configPath, 'utf8')
    await writeFile(configPath, original.replace(/\n/g, '\r\n'))
    const normalized = await normalizeLineEndings(configPath)
    assert.deepEqual(
      normalized,
      ['config.ini'],
      `expected config.ini to be normalized, got: ${normalized.join(', ')}`
    )
    const rewritten = await readFile(configPath, 'utf8')
    assert.ok(!rewritten.includes('\r\n'), 'config.ini must use LF endings')
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('the staged Server payload is never rewritten', async () => {
  const tree = await createPackageTree()
  try {
    // A CRLF inside the verified Server payload would invalidate the
    // verification the build performed against it.
    const payloadFile = path.join(
      tree.payloadRoot,
      'depends/server/dist/server/index.mjs'
    )
    await writeFile(payloadFile, 'const a = 1\r\n')
    const normalized = await normalizeLineEndings(
      path.join(tree.payloadRoot, 'depends/server/dist/server')
    )
    assert.deepEqual(
      normalized,
      [],
      `the Server payload must not be rewritten, got: ${normalized.join(', ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('an arm64 package with arm64 binaries passes', async () => {
  const tree = await createPackageTree({ arch: 'arm64' })
  try {
    const result = await verifyTosPayload({
      payloadRoot: tree.payloadRoot,
      controlRoot: tree.controlRoot,
      appid: APPID,
      platform: 'aarch64',
    })
    assert.deepEqual(
      result.errors,
      [],
      `an arm64 package must be conforming: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('an arm64 package carrying x64 binaries is reported', async () => {
  const tree = await createPackageTree({ arch: 'x64' })
  try {
    const result = await verifyTosPayload({
      payloadRoot: tree.payloadRoot,
      controlRoot: tree.controlRoot,
      appid: APPID,
      platform: 'aarch64',
    })
    assert.ok(
      result.errors.some((error) => error.includes('ELF machine')),
      `expected an ELF architecture error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('an arm64 package declaring amd64 in control is reported', async () => {
  const tree = await createPackageTree({ arch: 'arm64' })
  try {
    const control = await readFile(
      path.join(tree.controlRoot, 'control'),
      'utf8'
    )
    await writeFile(
      path.join(tree.controlRoot, 'control'),
      control.replace(/^Architecture:.*$/m, 'Architecture: amd64')
    )
    const result = await verifyTosPayload({
      payloadRoot: tree.payloadRoot,
      controlRoot: tree.controlRoot,
      appid: APPID,
      platform: 'aarch64',
    })
    assert.ok(
      result.errors.some((error) => error.includes('Architecture')),
      `expected an Architecture error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('symbol versions are compared numerically, not lexically', () => {
  // A lexical comparison would rank "2.9" above "2.35" and wrongly accept a
  // binary that needs a newer glibc than TOS ships.
  assert.equal(compareVersions('2.35', '2.35'), 0)
  assert.equal(compareVersions('2.34', '2.35'), -1)
  assert.equal(compareVersions('2.36', '2.35'), 1)
  assert.equal(compareVersions('2.9', '2.35'), -1)
  assert.equal(compareVersions('2.35.1', '2.35'), 1)
  assert.equal(compareVersions('3.4.30', '3.4.9'), 1)
  assert.equal(compareVersions('2.28', '2.35'), -1)
})

test('symbol names are parsed into a prefix and a version', () => {
  assert.deepEqual(versionOf('GLIBC_2.35'), {
    prefix: 'GLIBC',
    version: '2.35',
  })
  assert.deepEqual(versionOf('GLIBCXX_3.4.30'), {
    prefix: 'GLIBCXX',
    version: '3.4.30',
  })
  assert.equal(versionOf('not-a-symbol'), undefined)
})

test('the distance to the ABI ceiling follows each scheme', () => {
  // glibc counts releases in its minor component, libstdc++ in its patch
  // component. A shared scheme would report the wrong headroom.
  assert.equal(versionDistance('2.34', '2.35'), 1)
  assert.equal(versionDistance('2.28', '2.35'), 7)
  assert.equal(versionDistance('3.4.29', '3.4.30'), 1)
  assert.equal(versionDistance('3.4.21', '3.4.30'), 9)
  assert.equal(versionDistance('2.35', '2.35'), 0)
  // Different series are not comparable.
  assert.equal(versionDistance('3.4.30', '2.35'), Number.POSITIVE_INFINITY)
})

test('the ELF machine is read from a real header', () => {
  assert.equal(elfMachine(elfHeader(62)), 62)
  assert.equal(elfMachine(elfHeader(183)), 183)
  assert.equal(elfMachine(Buffer.from('not an elf file at all')), undefined)
  // A big-endian or 32-bit object is not a supported package binary.
  const wrongClass = elfHeader(62)
  wrongClass[4] = 1
  assert.equal(elfMachine(wrongClass), undefined)
})

test('the Debian control is specialised for the build target', () => {
  const control = [
    'Package: motrix-tnas',
    'Version: 2.7.1',
    'Architecture: amd64',
    'Maintainer: Motrix <a@example.com>',
    'Description: Motrix',
    '',
  ].join('\n')

  // A no-op rewrite must be accepted: the x86_64 build replaces amd64 with
  // amd64 and 2.7.1 with 2.7.1, and that is not a failure.
  const x86 = specializeControl(control, {
    version: '2.7.1',
    platform: 'x86_64',
  })
  assert.match(x86, /^Version: 2\.7\.1$/m)
  assert.match(x86, /^Architecture: amd64$/m)
  assert.match(x86, /^Package: motrix-tnas$/m)

  // The arm64 build must declare arm64, or dpkg refuses the package on the
  // device because the declared architecture does not match the binaries.
  const arm = specializeControl(control, {
    version: '2.7.2',
    platform: 'aarch64',
  })
  assert.match(arm, /^Version: 2\.7\.2$/m)
  assert.match(arm, /^Architecture: arm64$/m)
})

test('a control file without the required fields is rejected', () => {
  assert.throws(
    () =>
      specializeControl('Package: x\n', {
        version: '1.0.0',
        platform: 'x86_64',
      }),
    /no Version field/
  )
  assert.throws(
    () =>
      specializeControl('Package: x\nVersion: 1.0.0\n', {
        version: '1.0.0',
        platform: 'x86_64',
      }),
    /no Architecture field/
  )
})

test('the device installer is wired into the repository', async () => {
  const library = path.join(
    REPOSITORY_ROOT,
    'scripts/lib/tos-device-api.mjs'
  )
  const cli = path.join(REPOSITORY_ROOT, 'scripts/install-tos-device.mjs')
  await readFile(library, 'utf8')
  const source = await readFile(cli, 'utf8')

  // The installer must never read the password from the command line, so the
  // credential can not leak into the process list or a shell history.
  assert.ok(
    !/--password\b/.test(source),
    'the installer must not accept a password option'
  )
  assert.ok(
    source.includes('TOS_PASSWORD'),
    'the installer must read the password from the environment'
  )

  // Every command of the flow has to be reachable through the package
  // scripts, otherwise the documented workflow cannot be run.
  const pkg = JSON.parse(
    await readFile(path.join(REPOSITORY_ROOT, 'package.json'), 'utf8')
  )
  for (const [script, command] of [
    ['install:tos', 'install'],
    ['install:tos:status', 'status'],
    ['install:tos:verify', 'verify'],
    ['install:tos:uninstall', 'uninstall'],
  ]) {
    assert.ok(pkg.scripts[script], `the ${script} script is missing`)
    assert.ok(
      pkg.scripts[script].includes(`install-tos-device.mjs ${command}`),
      `the ${script} script must run the ${command} command`
    )
  }

  // The installation guide has to exist in both languages, and both have to
  // point at the same installer.
  for (const guide of ['INSTALL.md', 'INSTALL.zh-CN.md']) {
    const content = await readFile(
      path.join(PACKAGING_DIR, guide),
      'utf8'
    )
    assert.ok(
      content.includes('install-tos-device.mjs'),
      `${guide} must document the installer`
    )
  }
})

async function main() {
  let failures = 0
  for (const { name, run } of cases) {
    try {
      await run()
      console.log(`ok  ${name}`)
    } catch (error) {
      failures += 1
      console.error(`not ok  ${name}`)
      console.error(`  ${error.message}`)
    }
  }
  console.log(`\n${cases.length - failures}/${cases.length} passed`)
  if (failures > 0) process.exitCode = 1
}


test('a lifecycle script that changes ownership is reported', async () => {
  const tree = await createPackageTree()
  try {
    const script = path.join(tree.controlRoot, 'postinst')
    const content = await readFile(script, 'utf8')
    await writeFile(script, content + '\nchown -R motrix-tnas /usr/local/motrix-tnas\n')
    const result = await verifyTosPayload({
      payloadRoot: tree.payloadRoot,
      controlRoot: tree.controlRoot,
      appid: APPID,
      platform: 'x86_64',
    })
    assert.ok(
      result.errors.some((error) => error.includes('must not change ownership')),
      `expected an ownership error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('the platform helper is accepted for access control', async () => {
  const tree = await createPackageTree()
  try {
    const result = await verifyTosPayload({
      payloadRoot: tree.payloadRoot,
      controlRoot: tree.controlRoot,
      appid: APPID,
      platform: 'x86_64',
    })
    assert.deepEqual(
      result.errors,
      [],
      `the shipped packaging must be conforming: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('the web interface title is renamed for the distribution', () => {
  const html = '<html><head><title>Motrix</title></head></html>'
  const rewritten = rewriteWebUiTitle(html, 'Motrix for TNAS')
  assert.ok(
    rewritten.includes('<title>Motrix for TNAS</title>'),
    `expected the title to be replaced, got: ${rewritten}`
  )
  assert.ok(
    !rewritten.includes('>Motrix<'),
    'the upstream title must not survive the rewrite'
  )
})

test('a document without a title is reported', () => {
  assert.throws(
    () => rewriteWebUiTitle('<html><head></head></html>', 'Motrix for TNAS'),
    /no <title> element/
  )
})

test('the compiled web i18next default follows the browser language', () => {
  // Shape taken from the minified renderer bundle: default and fallback share
  // one minified variable (names vary between builds).
  const script =
    'const Ir=Pr.map(x=>x),Lr=`en-US`,Rr=Lr,zr=new Map;init({lng:Lr,fallbackLng:Rr})'
  const patched = patchWebUiDefaultLocale(script)
  assert.ok(
    !patched.includes('Lr=`en-US`'),
    'the hard-coded English default must be gone'
  )
  assert.ok(
    patched.includes('navigator.language'),
    'the default must be derived from navigator.language'
  )
  assert.ok(
    patched.includes('Rr=Lr'),
    'fallback must stay tied to the default variable'
  )
  assert.ok(patched.includes('init({lng:Lr,fallbackLng:Rr})'))
  // Idempotent: a second pass must not throw or change the result.
  assert.equal(patchWebUiDefaultLocale(patched), patched)
})

test('an unexpected bundle shape is reported instead of silently skipped', () => {
  assert.throws(
    () => patchWebUiDefaultLocale('const Lr=`fr`,Rr=Lr;'),
    /exactly one default-locale definition/
  )
  assert.throws(
    () => patchWebUiDefaultLocale('const a=`en-US`,b=a,c=`en-US`,d=c;'),
    /exactly one default-locale definition/
  )
})

test('the document lang attribute is neutralised for browser detection', () => {
  const html = '<html lang="en-US"><head><title>Motrix</title></head></html>'
  const patched = patchWebUiHtmlLocale(html)
  assert.ok(patched.includes('<html lang="">'))
  assert.equal(patchWebUiHtmlLocale(patched), patched)
})

test('a web interface title that differs from the name is caught', async () => {
  const tree = await createPackageTree()
  try {
    const archive = path.join(tree.payloadRoot, 'webui.bz2')
    const stage = await mkdtemp(path.join(os.tmpdir(), 'tos-webui-'))
    try {
      await writeFile(
        path.join(stage, 'index.html'),
        '<html><head><title>Something Else</title></head></html>'
      )
      const result = spawnSync(
        'tar',
        ['--force-local', '-cjf', archive, '-C', stage, '.'],
        { encoding: 'utf8' }
      )
      assert.equal(result.status, 0, 'the fixture archive must be created')
    } finally {
      await rm(stage, { recursive: true, force: true })
    }
    const checked = await verifyTosPayload({
      payloadRoot: tree.payloadRoot,
      controlRoot: tree.controlRoot,
      appid: APPID,
      platform: 'x86_64',
    })
    assert.ok(
      checked.errors.some((error) =>
        error.includes('does not match the application name')
      ),
      `expected a title mismatch error, got: ${checked.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('postinst grants the service account write access to every volume root', async () => {
  const source = await readFile(
    path.join(PACKAGING_DIR, 'DEBIAN/postinst'),
    'utf8'
  )
  assert.match(
    source,
    /for device in \/Volume\[0-9\]\*/,
    'postinst must iterate all volume roots'
  )
  assert.match(
    source,
    /u:\$\{APPID\}:rwx,m::rwx/,
    'postinst must raise the ACL mask so the named-user entry is effective'
  )
})

test('the launcher discovers all writable volumes as save roots', async () => {
  const source = await readFile(
    path.join(PACKAGING_DIR, 'bin/motrix-tnas'),
    'utf8'
  )
  assert.match(
    source,
    /for volume in \/Volume\[0-9\]\*/,
    'the launcher must enumerate volume roots at runtime'
  )
  assert.match(
    source,
    /add_allowed_root "\$\{volume\}"/,
    'volume roots must be added through the writability-checked helper'
  )
  assert.match(
    source,
    /\[ -w "\$\{candidate\}" \] \|\| return 0/,
    'unwritable roots must be filtered so the server still boots'
  )
  assert.match(
    source,
    /MOTRIX_ALLOWED_SAVE_DIRS="\$\{allowed:-\$\{download_root\}\}"/,
    'the discovered roots must feed MOTRIX_ALLOWED_SAVE_DIRS'
  )
  assert.match(
    source,
    /-z "\$\{MOTRIX_ALLOWED_SAVE_DIRS:-\}"/,
    'an explicit env override must win over discovery'
  )
  assert.match(
    source,
    /add_allowed_root "\$\{effective_save_dir\}"/,
    'the effective save directory must be added as a root when no writable volume covers it'
  )
})

test('the env template does not hardcode a volume number', async () => {
  const source = await readFile(
    path.join(PACKAGING_DIR, 'motrix-tnas.env'),
    'utf8'
  )
  const active = source
    .split('\n')
    .filter((line) => line.trim() && !line.trim().startsWith('#'))
    .join('\n')
  assert.ok(
    !/MOTRIX_ALLOWED_SAVE_DIRS=/.test(active),
    'the allowed roots must be discovered at runtime, not pinned in env'
  )
})

test('config.ini publishes the platform proxy route path', async () => {
  const config = JSON.parse(
    await readFile(path.join(PACKAGING_DIR, 'config.ini'), 'utf8')
  )
  assert.equal(
    config.path,
    '/v2/proxy/motrix-tnas/',
    'the app must be published on the platform /v2/proxy channel so TNAS Online forwards it'
  )
  assert.equal(config.open_path, true, 'route form still opens in a new tab')
  assert.ok(
    !config.type,
    'a route path must not combine with a type field (review will reject)'
  )
})

test('nginx route fragment proxies the path to the server port', async () => {
  const source = await readFile(
    path.join(PACKAGING_DIR, 'nginx/motrix-tnas.conf'),
    'utf8'
  )
  assert.match(
    source,
    /location \^~ \/v2\/proxy\/motrix-tnas\/ \{/,
    'fragment must declare the platform proxy channel with ^~ to beat the regex /v2/ location'
  )
  assert.match(
    source,
    /location \^~ \/motrix-tnas\/ \{/,
    'fragment must keep the portal route for direct access'
  )
  assert.match(
    source,
    /proxy_pass http:\/\/127\.0\.0\.1:16802\/;/,
    'trailing slash must strip the route prefix before proxying'
  )
  assert.match(
    source,
    /proxy_set_header Host \$http_host;/,
    'Host must keep the port for the WebSocket origin check'
  )
  assert.match(
    source,
    /proxy_set_header X-Forwarded-Proto \$scheme;/,
    'X-Forwarded-Proto is required for HTTPS WebSocket origin checks behind TNAS Online'
  )
  assert.ok(
    !/proxy_set_header Origin ['"]{2}/.test(source),
    'the Origin header must not be cleared (breaks the WS handshake)'
  )
})

test('postinst installs the nginx route via the shared guard and postrm removes it', async () => {
  const postinst = await readFile(
    path.join(PACKAGING_DIR, 'DEBIAN/postinst'),
    'utf8'
  )
  assert.match(
    postinst,
    /ensure-nginx-route/,
    'postinst must delegate to the shared nginx route guard'
  )
  assert.ok(
    !/ln -s "\$\{NGINX_ROUTE\}"/.test(postinst),
    'postinst must not duplicate the symlink logic'
  )
  const guard = await readFile(
    path.join(PACKAGING_DIR, 'bin/ensure-nginx-route'),
    'utf8'
  )
  assert.match(
    guard,
    /NGINX_INCLUDED="\$\{MOTRIX_NGINX_INCLUDED:-\/etc\/nginx\/conf\.d\/\$\{APPID\}\.conf\}"/,
    'guard must install the fragment into the nginx include directory'
  )
  assert.match(
    guard,
    /ln -sfn "\$\{NGINX_ROUTE\}" "\$\{NGINX_INCLUDED\}"/,
    'guard must symlink the payload fragment like platform-managed apps'
  )
  assert.match(
    guard,
    /nginx -t/,
    'guard must validate nginx config before reloading'
  )
  assert.match(
    guard,
    /rm -f "\$\{NGINX_INCLUDED\}"/,
    'a failed validation must roll the fragment back'
  )
  const unit = await readFile(
    path.join(PACKAGING_DIR, 'init.d', `${APPID}.service`),
    'utf8'
  )
  assert.match(
    unit,
    /^ExecStartPre=\+\/usr\/local\/motrix-tnas\/bin\/ensure-nginx-route$/m,
    'the unit must run the route guard as root on every service start'
  )
  const postrm = await readFile(
    path.join(PACKAGING_DIR, 'DEBIAN/postrm'),
    'utf8'
  )
  assert.match(
    postrm,
    /conf\.d\/\$\{APPID\}\.conf/,
    'postrm must remove the fragment on purge'
  )
})

test('a route-form config.ini passes package verification', async () => {
  const tree = await createPackageTree()
  try {
    const result = await check(tree)
    assert.ok(
      !result.errors.some((error) => error.includes('path must')),
      `route-form path must be accepted, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('an unconditional MOTRIX_DEFAULT_SAVE_DIR export is reported', async () => {
  const tree = await createPackageTree()
  try {
    const launcher = path.join(tree.payloadRoot, 'bin', APPID)
    const content = await readFile(launcher, 'utf8')
    await writeFile(
      launcher,
      content.replace(
        'export MOTRIX_DEFAULT_SAVE_DIR="${download_root}"',
        'export MOTRIX_DEFAULT_SAVE_DIR="${MOTRIX_DEFAULT_SAVE_DIR:-/Volume1/fallback}"'
      )
    )
    const result = await check(tree)
    assert.ok(
      hasError(result, 'must not unconditionally export MOTRIX_DEFAULT_SAVE_DIR'),
      `expected a seed-once error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('DEBIAN/conffiles is rejected to avoid interactive dpkg prompts', async () => {
  const tree = await createPackageTree()
  try {
    await writeFile(
      path.join(tree.controlRoot, 'conffiles'),
      `/usr/local/${APPID}/${APPID}.env\n`
    )
    const result = await check(tree)
    assert.ok(
      hasError(result, 'must not be used; it triggers an interactive dpkg prompt'),
      `expected a conffiles error, got: ${result.errors.join('; ')}`
    )
  } finally {
    await rm(tree.root, { recursive: true, force: true })
  }
})

test('a package without env backup and restore hooks is reported', async () => {
  for (const script of ['preinst', 'postinst']) {
    const tree = await createPackageTree()
    try {
      const file = path.join(tree.controlRoot, script)
      const content = await readFile(file, 'utf8')
      await writeFile(file, content.replace(/\.env\.(pre-upgrade|packaged)/g, ''))
      const result = await check(tree)
      assert.ok(
        hasError(result, 'must back up an operator-edited environment file') ||
          hasError(result, 'must restore an operator-edited environment file'),
        `expected an env persistence error for ${script}, got: ${result.errors.join('; ')}`
      )
    } finally {
      await rm(tree.root, { recursive: true, force: true })
    }
  }
})

/** Convert a Windows path to the POSIX form accepted by Git Bash. */
function toBashPath(value) {
  const normalized = value.replace(/\\/g, '/')
  return /^[A-Za-z]:\//.test(normalized)
    ? `/${normalized[0].toLowerCase()}${normalized.slice(2)}`
    : normalized
}

/**
 * Run the real launcher with a disposable APP_DIR. The final exec is replaced
 * by an env dump so the test observes the exact MOTRIX_DEFAULT_SAVE_DIR the
 * server would receive, without starting Motrix.
 *
 * mode:
 *   fresh      - no settings.json at all (first boot)
 *   writable   - settings.json points at an existing, writable directory
 *   unwritable - settings.json points at a directory that does not exist
 *   corrupt    - settings.json is not valid JSON
 */
async function runLauncherSeed({ mode = 'fresh', env }) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tos-launcher-'))
  try {
    const dataDir = path.join(root, 'data')
    await mkdir(path.join(dataDir, 'downloads'), { recursive: true })
    await mkdir(path.join(root, 'depends/node/bin'), { recursive: true })
    await mkdir(path.join(root, 'depends/server/dist/server'), {
      recursive: true,
    })
    await writeFile(
      path.join(root, 'depends/server/dist/server/index.mjs'),
      'stub'
    )
    const settingsFile = path.join(dataDir, 'settings.json')
    if (mode === 'writable') {
      const chosen = path.join(root, 'chosen')
      await mkdir(chosen, { recursive: true })
      await writeFile(
        settingsFile,
        JSON.stringify({ app: { defaultSaveDir: chosen } })
      )
    } else if (mode === 'unwritable') {
      await writeFile(
        settingsFile,
        JSON.stringify({
          app: { defaultSaveDir: path.join(root, 'missing-directory') },
        })
      )
    } else if (mode === 'corrupt') {
      await writeFile(settingsFile, '{not json')
    }
    const launcher = (
      await readFile(path.join(PACKAGING_DIR, 'bin', APPID), 'utf8')
    )
      .replace(
        'APP_DIR="/usr/local/${APPID}"',
        `APP_DIR="${toBashPath(root)}"`
      )
      .replace(
        'NODE_BIN="${APP_DIR}/depends/node/bin/node"',
        `NODE_BIN="${toBashPath(process.execPath)}"`
      )
      .replace(
        'exec "${NODE_BIN}" "${SERVER_DIR}/dist/server/index.mjs"',
        'printf "SEED=%s\\nALLOWED=%s\\n" "${MOTRIX_DEFAULT_SAVE_DIR:-<unset>}" "${MOTRIX_ALLOWED_SAVE_DIRS:-<unset>}"'
      )
      // The launcher discovers the download root by scanning /Volume<N>. On a
      // real TOS device that scan finds the live shared folder, so the test
      // would observe the production path instead of the disposable tree.
      // Point the scan at a directory that cannot exist to keep the test
      // hermetic on the device as well as on a development machine.
      .replaceAll('/Volume[0-9]*', '/__tos_test_no_volume__[0-9]*')
    const launcherPath = path.join(root, 'bin-launcher')
    await writeFile(launcherPath, launcher, { mode: 0o755 })
    const result = spawnSync('bash', [toBashPath(launcherPath)], {
      encoding: 'utf8',
      env: {
        ...process.env,
        ...env,
        MOTRIX_DEFAULT_SAVE_DIR: env?.MOTRIX_DEFAULT_SAVE_DIR ?? '',
      },
    })
    assert.equal(result.status, 0, `launcher failed: ${result.stderr}`)
    return {
      seed: /SEED=(.*)/.exec(result.stdout)?.[1],
      allowed: /ALLOWED=(.*)/.exec(result.stdout)?.[1],
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('the launcher seeds the default save dir only on first boot', async () => {
  const seeded = await runLauncherSeed({})
  assert.ok(seeded.seed && seeded.seed.endsWith('/data/downloads'), `unexpected seed: ${seeded.seed}`)

  const preserved = await runLauncherSeed({ mode: 'writable' })
  assert.equal(preserved.seed, '<unset>', 'a configured path must not be overwritten')

  const repaired = await runLauncherSeed({ mode: 'corrupt' })
  assert.ok(repaired.seed && repaired.seed.endsWith('/data/downloads'), `unexpected repair seed: ${repaired.seed}`)

  const explicit = await runLauncherSeed({
    mode: 'writable',
    env: { MOTRIX_DEFAULT_SAVE_DIR: '/Volume2/Custom' },
  })
  assert.equal(explicit.seed, '/Volume2/Custom', 'an explicit operator override must win')
})

test('an unusable configured directory falls back to the download root', async () => {
  const fallback = await runLauncherSeed({ mode: 'unwritable' })
  assert.ok(
    fallback.seed && fallback.seed.endsWith('/data/downloads'),
    `expected a fallback seed, got: ${fallback.seed}`
  )
})

test('the allowed roots always cover the configured save directory', async () => {
  // Simulates TOS resetting the ACL mask on every /Volume<N> root to r-x:
  // no volume root is writable, but the user's chosen directory is.
  const preserved = await runLauncherSeed({ mode: 'writable' })
  const roots = (preserved.allowed ?? '').split(':').map((entry) =>
    entry.replace(/\\/g, '/')
  )
  assert.ok(
    roots.some((entry) => entry.endsWith('/chosen')),
    `the configured save directory must be an allowed root when no volume root is writable, got: ${preserved.allowed}`
  )
  assert.ok(
    roots.some((entry) => entry.endsWith('/data/downloads')),
    `the download root must remain allowed, got: ${preserved.allowed}`
  )

  const fresh = await runLauncherSeed({})
  assert.ok(
    (fresh.allowed ?? '')
      .split(':')
      .some((entry) => entry.replace(/\\/g, '/').endsWith('/data/downloads')),
    `a first boot must still allow the download root, got: ${fresh.allowed}`
  )

  const explicit = await runLauncherSeed({
    mode: 'writable',
    env: { MOTRIX_ALLOWED_SAVE_DIRS: '/custom/root' },
  })
  assert.equal(explicit.allowed, '/custom/root', 'an explicit allowed-roots override must win')
})

test('build-account sanitisation keeps tar checksums valid and credits intact', () => {
  const header = Buffer.alloc(512, 0)
  header.write('ustar\0', 257, 'ascii')
  header.write('robertlee'.padEnd(32, '\0'), 265, 'latin1')
  header.write('robertlee'.padEnd(32, '\0'), 297, 'latin1')
  const { buffer, changed } = sanitizeTarHeaders(header)
  assert.equal(changed, 2)
  assert.equal(buffer.toString('latin1', 265, 274), 'root\0\0\0\0\0')
  assert.equal(buffer.toString('latin1', 297, 306), 'root\0\0\0\0\0')

  const actualChecksum = buffer.toString('ascii', 148, 156)
  buffer.fill(0x20, 148, 156)
  let expected = 0
  for (const byte of buffer) expected += byte
  assert.equal(
    actualChecksum,
    `${expected.toString(8).padStart(6, '0')}\0 `
  )

  const binary = Buffer.from(
    '/home/robert-lee/.cargo/registry\0Robert Lee <a@b.c>\0',
    'latin1'
  )
  const cleaned = sanitizeBinaryPaths(binary)
  assert.equal(cleaned.changed, 1)
  assert.equal(cleaned.buffer.length, binary.length)
  assert.equal(
    cleaned.buffer.toString('latin1'),
    '/home/xxxxxxxxxx/.cargo/registry\0Robert Lee <a@b.c>\0'
  )
})

let bashSymlinkSupported
function supportsBashSymlink() {
  if (bashSymlinkSupported !== undefined) return bashSymlinkSupported
  const probe = spawnSync(
    'bash',
    ['-c', 'd=$(mktemp -d) && ln -s "$d/a" "$d/b" && rm -f "$d/b" && rmdir "$d"'],
    { encoding: 'utf8' }
  )
  bashSymlinkSupported = probe.status === 0
  return bashSymlinkSupported
}

/**
 * Run the real nginx route guard against a disposable include directory with
 * a stub nginx binary so the test observes symlink creation and reloads
 * without touching the host's nginx.
 *
 * initial: "missing" | "correct" | "stale"
 */
async function runNginxRouteGuard({ initial = 'missing', nginxTestOk = true } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'tos-route-'))
  try {
    const includeDir = path.join(root, 'conf.d')
    await mkdir(includeDir, { recursive: true })
    const route = path.join(root, 'motrix-tnas.conf')
    await writeFile(route, '# packaged route\n')
    const included = path.join(includeDir, 'motrix-tnas.conf')
    const stale = path.join(root, 'stale.conf')
    await writeFile(stale, '# stale route\n')
    if (initial === 'correct') await symlink(route, included)
    else if (initial === 'stale') await symlink(stale, included)

    const marker = path.join(root, 'reloaded')
    const nginxStub = path.join(root, 'nginx')
    await writeFile(
      nginxStub,
      [
        '#!/bin/bash',
        'case "$*" in',
        '  "-t") exit "${NGINX_STUB_TEST_OK:-0}" ;;',
        '  "-s reload") printf "reload\\n" >> "${NGINX_STUB_MARKER}" ;;',
        'esac',
        'exit 0',
        '',
      ].join('\n'),
      { mode: 0o755 }
    )

    const guardSource = await readFile(
      path.join(PACKAGING_DIR, 'bin/ensure-nginx-route'),
      'utf8'
    )
    const guardPath = path.join(root, 'ensure-nginx-route')
    await writeFile(guardPath, guardSource, { mode: 0o755 })
    const result = spawnSync('bash', [toBashPath(guardPath)], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${root}${path.delimiter}${process.env.PATH}`,
        MOTRIX_NGINX_ROUTE: toBashPath(route),
        MOTRIX_NGINX_INCLUDED: toBashPath(included),
        NGINX_STUB_MARKER: toBashPath(marker),
        NGINX_STUB_TEST_OK: nginxTestOk ? '0' : '1',
      },
    })
    let linkTarget = null
    try {
      linkTarget = await readlink(included)
    } catch {}
    let reloaded = 0
    try {
      reloaded = (await readFile(marker, 'utf8')).trim().split('\n').length
    } catch {}
    return {
      status: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      linkTarget,
      reloaded,
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
}

test('the nginx route guard restores a missing or stale symlink without blocking startup', async () => {
  if (!supportsBashSymlink()) {
    console.log(
      '  # skipped: this host cannot create symlinks; the Linux target runs the behavioural checks'
    )
    return
  }
  const restored = await runNginxRouteGuard({ initial: 'missing' })
  assert.equal(
    restored.status,
    0,
    `guard failed: ${restored.error ?? restored.stderr}`
  )
  assert.ok(
    restored.linkTarget && restored.linkTarget.endsWith('motrix-tnas.conf'),
    `a missing symlink must be recreated, got: ${restored.linkTarget}`
  )
  assert.equal(restored.reloaded, 1, 'nginx must be reloaded after a rebuild')

  const untouched = await runNginxRouteGuard({ initial: 'correct' })
  assert.equal(untouched.status, 0)
  assert.equal(untouched.reloaded, 0, 'a correct symlink must not reload nginx')

  const repaired = await runNginxRouteGuard({ initial: 'stale' })
  assert.equal(repaired.status, 0)
  assert.ok(
    !repaired.linkTarget.endsWith('stale.conf'),
    'a stale symlink must be replaced'
  )
  assert.equal(repaired.reloaded, 1, 'nginx must be reloaded after a repair')

  const rolledBack = await runNginxRouteGuard({
    initial: 'missing',
    nginxTestOk: false,
  })
  assert.equal(rolledBack.status, 0, 'a bad nginx config must not block Motrix')
  assert.equal(rolledBack.linkTarget, null, 'a failed include must be rolled back')
  assert.equal(rolledBack.reloaded, 0, 'nginx must not be reloaded when validation fails')
})

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main()
}
