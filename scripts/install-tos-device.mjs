#!/usr/bin/env node
/**
 * Install a Deb package on a TOS 7 device through the platform API.
 *
 * The platform exposes an application API under `/app/`. A package is
 * uploaded in chunks, parsed by the platform, and then confirmed:
 *
 *   POST /v2/login                       log in, receive the CSRF token
 *   POST /app/install/info               upload one chunk
 *   GET  /app/install/info/status        read the parse result
 *   POST /app/install/manual             confirm and install
 *
 * The platform then unpacks the package, provisions the service account,
 * registers the systemd unit, creates the desktop shortcut and starts the
 * application.
 *
 * Commands:
 *   install     upload a package and install it (the default)
 *   status      report what the platform knows about the application
 *   verify      check that the installed application answers
 *   uninstall   remove the application through the platform API
 *
 * Usage:
 *   TOS_PASSWORD=... node scripts/install-tos-device.mjs install \
 *     --host 192.168.3.50 --package release/tos/x86_64/motrix-tnas_x86_64.deb
 *
 * The password is read from the environment so that it never reaches the
 * process list, the shell history or a log file. It is encrypted with the
 * RSA public key the platform hands out during the first request.
 */

import { existsSync } from 'node:fs'
import { writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import {
  APPLICATION_NAME,
  DEFAULT_APP_ID,
  DEFAULT_APP_PORT,
  DEFAULT_PLATFORM_PORT,
  DEFAULT_USERNAME,
  TosDeviceClient,
  confirmInstall,
  parseInstallPath,
  probeRuntime,
  uploadPackage,
  verifyChecksum,
  waitForRuntime,
} from './lib/tos-device-api.mjs'

const REPOSITORY_ROOT = path.resolve(import.meta.dirname, '..')

/** The architectures the platform packages are built for. */
const PLATFORMS = ['x86_64', 'aarch64']

/** Read one line from standard input. */
function ask(question) {
  return new Promise((resolve) => {
    process.stdout.write(question)
    const input = process.stdin
    const onData = (chunk) => {
      input.pause()
      input.removeListener('data', onData)
      resolve(chunk.toString('utf8'))
    }
    input.setEncoding('utf8')
    input.resume()
    input.once('data', onData)
  })
}

/**
 * Save a verification image and ask for the code.
 *
 * The platform answers a correct password with a graphical challenge once it
 * has seen too many failed attempts. There is no way around the image, so the
 * operator reads it.
 *
 * The code can also be handed in through the `TOS_VERIFY_CODE` environment
 * variable, which keeps a non-interactive run possible.
 */
async function promptForVerificationCode(dataUrl) {
  const preset = process.env.TOS_VERIFY_CODE?.trim()
  if (preset) {
    console.log('  the platform asked for a verification code')
    console.log('  the code was taken from TOS_VERIFY_CODE')
    return preset
  }
  const file = path.join(os.tmpdir(), `tos-verification-${Date.now()}.png`)
  await writeFile(file, Buffer.from(dataUrl.split(',', 2)[1], 'base64'))
  console.log('')
  console.log('  the platform asked for a verification code')
  console.log(`  the image was saved to: ${file}`)
  const answer = await ask('  verification code: ')
  await rm(file, { force: true })
  return answer.trim()
}

/**
 * Find the package of a given architecture.
 *
 * The build writes to `release/tos/<platform>` under the repository root, and
 * the release artifacts of a workspace build live one level above it, so both
 * locations are searched.
 */
async function resolvePackage(platform) {
  const name = `motrix-tnas_${platform}.deb`
  const candidates = [
    path.join(process.cwd(), 'release/tos', platform, name),
    path.join(REPOSITORY_ROOT, 'release/tos', platform, name),
    path.join(REPOSITORY_ROOT, '..', 'release/tos', platform, name),
  ]
  for (const candidate of candidates) {
    if (existsSync(candidate)) return path.resolve(candidate)
  }
  throw new Error(
    `no package was found for ${platform}. Looked in:\n  - ` +
      candidates.map((entry) => path.resolve(entry)).join('\n  - ')
  )
}

/** Resolve the checksum file that belongs to a package. */
function resolveChecksum(packagePath) {
  const candidate = `${packagePath}.sha256`
  return candidate
}

/**
 * Read a numeric option.
 *
 * A wrong value has to be reported before the installer talks to the device,
 * because a silent `NaN` would turn into a request to an undefined host.
 */
function portNumber(value, fallback, label) {
  if (value === undefined) return fallback
  const parsed = Number(value)
  if (!Number.isInteger(parsed) || parsed <= 0)
    throw new Error(`${label} must be a positive whole number, got ${value}`)
  return parsed
}

async function main(argv = process.argv.slice(2)) {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      host: { type: 'string' },
      port: { type: 'string' },
      username: { type: 'string' },
      package: { type: 'string' },
      platform: { type: 'string', default: 'x86_64' },
      checksum: { type: 'string' },
      'app-id': { type: 'string' },
      'app-port': { type: 'string' },
      timeout: { type: 'string' },
      json: { type: 'boolean', default: false },
      help: { type: 'boolean', default: false },
    },
  })

  const command = positionals[0] ?? 'install'
  if (values.help) {
    console.log(usage())
    return
  }
  if (!['install', 'status', 'verify', 'uninstall'].includes(command))
    throw new Error(`unknown command: ${command}`)

  if (!values.host) throw new Error('--host is required')
  const platform = values.platform
  if (!PLATFORMS.includes(platform))
    throw new Error(
      `--platform must be one of ${PLATFORMS.join(', ')}, got ${platform}`
    )

  const host = values.host
  const platformPort = portNumber(values.port, DEFAULT_PLATFORM_PORT, '--port')
  const appPort = portNumber(
    values['app-port'],
    DEFAULT_APP_PORT,
    '--app-port'
  )
  const appId = values['app-id'] ?? DEFAULT_APP_ID
  const timeoutSeconds = portNumber(values.timeout, 300, '--timeout')
  const timeoutMs = timeoutSeconds * 1000

  const password = process.env.TOS_PASSWORD
  if (!password)
    throw new Error(
      'the password is missing; set it in the TOS_PASSWORD environment variable'
    )

  const baseUrl = `http://${host}:${platformPort}`
  const client = new TosDeviceClient({
    baseUrl,
    username: values.username ?? DEFAULT_USERNAME,
    password,
  })
  const say = (line) => {
    if (!values.json) console.log(line)
  }

  say(`connecting to ${baseUrl}`)
  await client.login(promptForVerificationCode)
  say('  logged in')

  if (command === 'status') {
    const info = await client.readApplicationInfo(appId)
    const running = await client.isRunning(appId)
    const report = {
      app_id: appId,
      name: info?.name ?? null,
      publisher: info?.publisher ?? null,
      version: info?.version ?? null,
      path: info?.path ?? null,
      install_path: info?.install_path ?? null,
      running,
    }
    if (values.json) console.log(JSON.stringify(report, null, 2))
    else
      for (const [key, value] of Object.entries(report))
        console.log(`  ${key.padEnd(13)} ${value}`)
    return
  }

  if (command === 'verify') {
    const info = await client.readApplicationInfo(appId)
    const running = await client.isRunning(appId)
    // A stopped application refuses the connection, so the probe failure is
    // part of the report instead of an error that ends the command.
    let runtime = { reachable: false, title: undefined }
    try {
      runtime = await probeRuntime({ host, port: appPort })
    } catch (error) {
      runtime = { reachable: false, title: undefined, error: error.message }
    }
    const report = {
      app_id: appId,
      installed: Boolean(info),
      name: info?.name ?? null,
      version: info?.version ?? null,
      running,
      reachable: runtime.reachable,
      title: runtime.title ?? null,
      expected_title: APPLICATION_NAME,
      title_matches: runtime.title === APPLICATION_NAME,
    }
    if (values.json) console.log(JSON.stringify(report, null, 2))
    else {
      for (const [key, value] of Object.entries(report))
        console.log(`  ${key.padEnd(15)} ${value}`)
    }
    const problems = []
    if (!report.installed) problems.push('the application is not installed')
    if (!running) problems.push('the platform reports the service as stopped')
    if (!runtime.reachable)
      problems.push(`the application does not answer on port ${appPort}`)
    if (!report.title_matches)
      problems.push(
        `the document title is ${JSON.stringify(runtime.title ?? null)}, ` +
          `expected ${JSON.stringify(APPLICATION_NAME)}`
      )
    if (problems.length > 0)
      throw new Error(`verification failed: ${problems.join('; ')}`)
    say('  the installation is healthy')
    return
  }

  if (command === 'uninstall') {
    const removed = await client.remove(appId)
    if (removed.payload?.code === false)
      throw new Error(
        `the removal was refused: ${removed.payload?.msg ?? removed.text}`
      )
    say(`  the application ${appId} was removed`)
    return
  }

  // install
  const packagePath = values.package
    ? path.resolve(values.package)
    : await resolvePackage(platform)
  const checksumPath = values.checksum
    ? path.resolve(values.checksum)
    : resolveChecksum(packagePath)
  if (!existsSync(packagePath))
    throw new Error(`the package does not exist: ${packagePath}`)
  if (existsSync(checksumPath)) {
    const digest = await verifyChecksum(packagePath, checksumPath)
    say(`  checksum verified: ${digest}`)
  } else if (values.checksum) {
    throw new Error(`the checksum file does not exist: ${checksumPath}`)
  }

  const { info } = await uploadPackage(client, packagePath, appId, {
    onProgress: say,
    timeoutMs,
    relogin: async () => {
      say('  the session expired, logging in again')
      await client.login(promptForVerificationCode)
    },
  })

  const installPath = parseInstallPath(info.install_path)
  say(`  confirming on ${installPath || 'the default volume'}`)
  await confirmInstall(client, info, appId)
  say('  the package is installed')

  const runtime = await waitForRuntime({
    host,
    port: appPort,
    timeoutMs: Math.min(timeoutMs, 60_000),
  })
  if (!runtime.reachable)
    say(
      `  warning: the application does not answer on port ${appPort} yet. ` +
        'Check the service with `journalctl -u motrix-tnas`.'
    )
  else
    say(`  the application answers on port ${appPort} (${runtime.title})`)

  const url = info.path?.replace('${ip}', host) ?? `http://${host}:${appPort}`
  say(`  open ${url} to reach it`)
  if (values.json)
    console.log(
      JSON.stringify(
        {
          app_id: appId,
          name: info.name,
          version: info.version,
          url,
          reachable: runtime.reachable,
          title: runtime.title ?? null,
        },
        null,
        2
      )
    )
}

function usage() {
  return [
    'Usage:',
    '  TOS_PASSWORD=<password> node scripts/install-tos-device.mjs ' +
      '[command] --host <device-ip> [options]',
    '',
    'Commands:',
    '  install     Upload a package and install it (the default)',
    '  status      Report what the platform knows about the application',
    '  verify      Check that the installed application answers',
    '  uninstall   Remove the application through the platform API',
    '',
    'Options:',
    `  --host         Device address (required)`,
    `  --port         Platform web port (default ${DEFAULT_PLATFORM_PORT})`,
    `  --username     Account on the device (default ${DEFAULT_USERNAME})`,
    '  --package      Deb package to install',
    `  --platform     Package architecture (default x86_64, one of ${PLATFORMS.join(', ')})`,
    '  --checksum     sha256 file to verify before the upload',
    `  --app-id       Application identifier (default ${DEFAULT_APP_ID})`,
    `  --app-port     Application port for the check (default ${DEFAULT_APP_PORT})`,
    '  --timeout      Seconds to wait for the platform (default 300)',
    '  --json         Print the result as JSON',
    '  --help         Show this text',
    '',
    'The password is read from the TOS_PASSWORD environment variable so',
    'that it never appears in the process list. A verification code can be',
    'handed in through TOS_VERIFY_CODE to run without a terminal.',
  ].join('\n')
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error) => {
    console.error(`error: ${error.message}`)
    process.exitCode = 1
  })
}

export { main, resolvePackage }
