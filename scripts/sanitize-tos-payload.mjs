#!/usr/bin/env node
/**
 * Strip build-account identity traces from a staged TOS payload.
 *
 * The distributed package intentionally credits "Robert Lee" as publisher,
 * but must not leak the build machine's OS account name (`robertlee` /
 * `robert-lee`) through archive metadata or Rust panic path strings. Those
 * traces are invisible at runtime yet travel with every copy of the deb.
 *
 * Two places are sanitised in place, with identical byte lengths so neither
 * ELF sections nor tar block boundaries can shift:
 *   - webui.bz2: ustar uname/gname fields (and any PAX uname/gname records)
 *   - depends/server/bin/motrix-finalize-fs: /home/<build-user>/ paths
 *
 * Usage:
 *   node scripts/sanitize-tos-payload.mjs <payload-dir>
 */

import { spawnSync } from 'node:child_process'
import { readFile, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

/** Matches the build account only, never the "Robert Lee" publisher credit. */
const BUILD_ACCOUNT = /robert[-_]?lee/i
const HOME_PATH = /\/home\/([A-Za-z0-9._-]*robert[-_]?lee[A-Za-z0-9._-]*)\//gi
const PAX_NAME = /\b(uname|gname)=(robert[-_]?lee)/gi

function run(command, args, input) {
  const result = spawnSync(command, args, { input, maxBuffer: 256 * 1024 * 1024 })
  if (result.error || result.status !== 0)
    throw new Error(
      `${command} ${args.join(' ')} failed: ${result.error?.message ?? result.stderr?.toString() ?? result.status}`
    )
  return result.stdout
}

/** Recompute the ustar header checksum (bytes 148..156) after editing a header. */
function updateTarChecksum(buffer, offset) {
  buffer.fill(0x20, offset + 148, offset + 156)
  let sum = 0
  for (let i = 0; i < 512; i++) sum += buffer[offset + i]
  buffer.write(`${sum.toString(8).padStart(6, '0')}\0 `, offset + 148, 'ascii')
}

/**
 * Rewrite owner/group names in a tar stream without changing any other byte.
 * Ustar headers store uname at 265..297 and gname at 297..329 (32 bytes each,
 * NUL padded). PAX extended headers are handled as a backup.
 */
export function sanitizeTarHeaders(tarBuffer, replacement = 'root') {
  const buffer = Buffer.from(tarBuffer)
  let changed = 0

  for (let offset = 0; offset + 512 <= buffer.length; offset += 512) {
    const magic = buffer.toString('ascii', offset + 257, offset + 263)
    if (!magic.startsWith('ustar')) continue
    let headerChanged = false
    for (const fieldStart of [265, 297]) {
      const name = buffer
        .toString('latin1', offset + fieldStart, offset + fieldStart + 32)
        .replace(/\0.*$/, '')
      if (!BUILD_ACCOUNT.test(name)) continue
      const padded = Buffer.alloc(32, 0)
      padded.write(replacement, 0, 'latin1')
      padded.copy(buffer, offset + fieldStart)
      headerChanged = true
      changed++
    }
    if (headerChanged) updateTarChecksum(buffer, offset)
  }

  // latin1 is a lossless 1:1 byte mapping, so in-place equal-length string
  // replacement cannot corrupt binary members inside the tar stream.
  const paxText = buffer.toString('latin1')
  const paxFixed = paxText.replace(PAX_NAME, (_match, key, value) =>
    `${key}=${'x'.repeat(value.length)}`
  )
  if (paxFixed !== paxText) {
    Buffer.from(paxFixed, 'latin1').copy(buffer)
    changed++
  }

  return { buffer, changed }
}

/** Blank out the build account inside /home/<user>/ paths, preserving length. */
export function sanitizeBinaryPaths(buffer) {
  const text = buffer.toString('latin1')
  let changed = 0
  const fixed = text.replace(HOME_PATH, (_match, user) => {
    changed++
    return `/home/${'x'.repeat(user.length)}/`
  })
  return { buffer: Buffer.from(fixed, 'latin1'), changed }
}

export async function sanitizePayload(payloadDir) {
  const summary = {}

  const webui = path.join(payloadDir, 'webui.bz2')
  if ((await stat(webui).catch(() => undefined))?.isFile()) {
    const tarBytes = run('bunzip2', ['-c', webui])
    const { buffer, changed } = sanitizeTarHeaders(tarBytes)
    if (changed) await writeFile(webui, run('bzip2', ['-c'], buffer))
    summary.webuiHeaderFields = changed
  }

  const helper = path.join(payloadDir, 'depends/server/bin/motrix-finalize-fs')
  if ((await stat(helper).catch(() => undefined))?.isFile()) {
    const { buffer, changed } = sanitizeBinaryPaths(await readFile(helper))
    if (changed) await writeFile(helper, buffer)
    summary.helperPaths = changed
  }

  return summary
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  const payloadDir = process.argv[2]
  if (!payloadDir) {
    console.error('usage: sanitize-tos-payload.mjs <payload-dir>') // eslint-disable-line no-console
    process.exitCode = 2
  } else {
    const summary = await sanitizePayload(path.resolve(payloadDir))
    console.log(
      `sanitised: webui tar fields=${summary.webuiHeaderFields ?? 0}, helper paths=${summary.helperPaths ?? 0}`
    )
  }
}
