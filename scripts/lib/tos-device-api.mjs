/**
 * Client for the TOS 7 platform application API.
 *
 * The platform exposes an application API under `/app/`. A package is
 * uploaded in chunks, parsed by the platform, and then confirmed:
 *
 *   POST /v2/login                       log in, receive the CSRF token
 *   POST /app/install/info               upload one chunk
 *   GET  /app/install/info/status        read the parse result
 *   POST /app/install/manual             confirm and install
 *   DELETE /app/remove                   uninstall
 *
 * The platform then unpacks the package, provisions the service account,
 * registers the systemd unit, creates the desktop shortcut and starts the
 * application.
 *
 * The module holds no I/O of its own beyond reading the package file, so the
 * whole flow can be exercised against a stub server in the tests.
 */

import {
  constants,
  createHash,
  createPublicKey,
  publicEncrypt,
} from 'node:crypto'
import { open, readFile } from 'node:fs/promises'
import path from 'node:path'

/** The platform accepts chunks of this size. */
export const CHUNK_SIZE = 10 * 1024 * 1024

/** The port the platform serves its web interface on. */
export const DEFAULT_PLATFORM_PORT = 8181

/** The port the installed application serves its web interface on. */
export const DEFAULT_APP_PORT = 16802

/** The application identifier of this package. */
export const DEFAULT_APP_ID = 'motrix-tnas'

/** The default account on the device. */
export const DEFAULT_USERNAME = 'robert-lee'

/** The application name the package declares. */
export const APPLICATION_NAME = 'Motrix for TNAS'

/**
 * Convert the key the platform hands out into a key Node can use.
 *
 * Two details matter here. The value arrives base64 encoded, and the PEM
 * banner claims PKCS#1 while the document itself is an SPKI structure, so
 * the contents are re-banded instead of being reinterpreted.
 */
export function readPlatformPublicKey(value) {
  const pem = Buffer.from(value, 'base64').toString('utf8')
  const body = pem.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '')
  if (!body) throw new Error('the platform returned an empty public key')
  const der = Buffer.from(body, 'base64')
  const lines = der.toString('base64').match(/.{1,64}/g) ?? []
  return {
    key: createPublicKey(
      '-----BEGIN PUBLIC KEY-----\n' +
        `${lines.join('\n')}\n-----END PUBLIC KEY-----\n`
    ),
  }
}

/**
 * Encrypt the password with the platform's public key.
 *
 * The argument is either the base64 PEM the platform hands out or an already
 * parsed key object.
 */
export function encryptPassword(keyOrPem, password) {
  const key =
    typeof keyOrPem === 'string'
      ? readPlatformPublicKey(keyOrPem).key
      : keyOrPem
  return publicEncrypt(
    { key, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(password, 'utf8')
  ).toString('base64')
}

/**
 * Describe why a platform request failed.
 *
 * The platform answers with a generic error page, so the status code carries
 * most of the diagnosis. The hints are the ones that were confirmed on a real
 * device.
 */
export function explainFailure(status, text = '') {
  const detail = String(text ?? '').trim().slice(0, 200)
  if (status === 502)
    return (
      'the platform gateway answered 502. The Application.sock is probably a ' +
      'stale inode; restart the application service on the device so the ' +
      'socket is rebuilt'
    )
  if (status === 401) return 'the session was rejected; log in again'
  if (status === 403)
    return (
      'the platform refused the request. Either the session expired or the ' +
      'account is not allowed to install applications'
    )
  if (status === 404) return 'the platform does not know this endpoint'
  if (status >= 500)
    return `the platform failed with HTTP ${status}. The device service that ` +
      'answers this endpoint may be down'
  return `the platform answered HTTP ${status}`
}

/**
 * Extract the document title of an HTML page.
 */
export function extractDocumentTitle(html) {
  const match = String(html ?? '').match(/<title[^>]*>([\s\S]*?)<\/title>/i)
  return match ? match[1].trim() : undefined
}

/**
 * Reduce an install path to the volume the platform should use.
 *
 * The platform stores the resolved volume in the application metadata, so a
 * fresh installation has none and the platform picks its default volume.
 */
export function parseInstallPath(installPath) {
  if (typeof installPath !== 'string' || !installPath.startsWith('/'))
    return ''
  const [volume] = installPath.split('/').filter(Boolean)
  return volume ? `/${volume}` : ''
}

/**
 * Build the body of the confirmation request.
 */
export function buildInstallRequest(info, appId) {
  return {
    app_id: info?.id ?? appId,
    install_path: parseInstallPath(info?.install_path),
    upload_path: info?.application_type === 'docker' ? '' : appId,
  }
}

/**
 * Compute the MD5 digest of a file.
 */
export async function hashFile(file) {
  const hash = createHash('md5')
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

/**
 * Compute the SHA-256 digest of a file.
 */
export async function hashFileSha256(file) {
  const hash = createHash('sha256')
  const handle = await open(file, 'r')
  try {
    const buffer = Buffer.allocUnsafe(1024 * 1024)
    for (;;) {
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null)
      if (bytesRead === 0) break
      hash.update(buffer.subarray(0, bytesRead))
    }
  } finally {
    await handle.close()
  }
  return hash.digest('hex')
}

/**
 * Verify a package against a `sha256sum` style checksum file.
 *
 * The checksum file names the file it belongs to, so the two are matched by
 * name and the digest is compared. Returns the digest that was verified.
 */
export async function verifyChecksum(packagePath, checksumPath) {
  const content = await readFile(checksumPath, 'utf8')
  const line = content
    .split(/\r?\n/)
    .map((entry) => entry.trim())
    .find((entry) => entry.length > 0 && !entry.startsWith('#'))
  if (!line) throw new Error(`the checksum file is empty: ${checksumPath}`)
  const match = line.match(/^([a-f0-9]{64})\s+\*?(.+)$/i)
  if (!match)
    throw new Error(
      `the checksum file has no sha256 line: ${checksumPath}`
    )
  const [, expected, name] = match
  const actual = await hashFileSha256(packagePath)
  if (actual !== expected.toLowerCase())
    throw new Error(
      `the checksum does not match for ${name}: ` +
        `expected ${expected.toLowerCase()}, got ${actual}`
    )
  return actual
}

/** A session with the platform application API. */
export class TosDeviceClient {
  /**
   * @param {object} options
   * @param {string} options.baseUrl   the platform root, e.g. `http://host:8181`
   * @param {string} options.username  the account on the device
   * @param {string} options.password  the password of that account
   * @param {Function} [options.fetchImpl]  the fetch implementation to use
   */
  constructor({ baseUrl, username, password, fetchImpl }) {
    this.baseUrl = baseUrl
    this.username = username
    this.password = password
    this.fetchImpl = fetchImpl ?? globalThis.fetch
    this.csrfToken = ''
    this.sessionCookie = ''
    this.verifyCookie = false
  }

  async request(requestPath, options = {}) {
    const headers = new Headers(options.headers ?? {})
    if (this.csrfToken) headers.set('X-Csrf-Token', this.csrfToken)
    // The platform expects the token as a cookie as well. Sending it before
    // the platform has issued a verification cookie makes the login take the
    // wrong branch and report a password failure, so the cookie is only added
    // once the platform has issued one.
    if (this.verifyCookie)
      headers.append('cookie', `X-Csrf-Token=${this.csrfToken}`)
    if (this.sessionCookie) headers.append('cookie', this.sessionCookie)
    const response = await this.fetchImpl(`${this.baseUrl}${requestPath}`, {
      ...options,
      headers,
    })
    const setCookie = response.headers.get('set-cookie')
    if (setCookie) {
      for (const part of setCookie.split(/,\s*(?=[^;=]+=)/)) {
        const [name, ...rest] = part.trim().split(';')[0].split('=')
        const value = rest.join('=')
        if (name === 'X-Csrf-Token') this.csrfToken = value
        if (name === 'TMSESSNAME') this.sessionCookie = `TMSESSNAME=${value}`
        // The platform issues this cookie together with the challenge image.
        if (name === 'tos_verify_id') this.verifyCookie = true
      }
    }
    const text = await response.text()
    let payload
    try {
      payload = JSON.parse(text)
    } catch {
      payload = undefined
    }
    return { status: response.status, text, payload, headers: response.headers }
  }

  /**
   * Log in.
   *
   * The first request establishes the session and hands out the RSA public
   * key; the second one carries the encrypted password.
   *
   * @param {(image: string, message: string) => Promise<string>} [onChallenge]
   *   called with the challenge image when the platform asks for a code
   */
  async login(onChallenge) {
    // The first request establishes the session and hands out the RSA public
    // key. The platform answers with 403 until the credentials are correct,
    // but the key and the cookie are part of that response.
    const priming = await this.request('/v2/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({}),
    })
    const headerPem = priming.headers?.get('x-rsa-token')
    if (!headerPem)
      throw new Error('the platform did not hand out a public key')

    let answer
    // The platform answers a correct password with a graphical challenge. The
    // challenge image travels in the response body and the answer is
    // submitted with the next attempt. Every response carries a fresh public
    // key, so the password is encrypted again for each attempt.
    //
    // The challenge cookie lives for about twenty seconds, so a stale answer
    // is answered with a new image instead of failing the whole login.
    let pem = headerPem
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const payload = {
        username: this.username,
        password: encryptPassword(pem, this.password),
      }
      if (answer) payload.code = answer

      const result = await this.request('/v2/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      // A successful login is signalled by an explicit `code: true`. Treating
      // any other payload as success is dangerous: when the platform blocks
      // the request (rate limit / anti-bot protection) it replies with an
      // empty body and 403, which used to be read as "logged in" and caused
      // every later /app/* call to fail with 403 while status/verify printed
      // a confident but false result.
      if (result.payload?.code === true) {
        if (!this.csrfToken)
          throw new Error('the platform did not hand out a CSRF token')
        return result
      }
      if (result.payload?.code !== false) {
        const hint =
          result.status === 403
            ? ' with no JSON body — the platform is refusing the request; ' +
              'wait for its protection to lift, or verify the credentials ' +
              'directly on the device'
            : ''
        throw new Error(
          `login failed: the platform returned an unexpected response ` +
            `(HTTP ${result.status})${hint}`
        )
      }

      const image = result.payload?.data
      const message = result.payload?.msg ?? result.text.slice(0, 200)
      if (typeof image !== 'string' || !image.startsWith('data:image')) {
        throw new Error(`login failed: ${message}`)
      }
      if (!onChallenge)
        throw new Error(
          `login failed: ${message}. The platform asked for a verification ` +
            'code, which needs an interactive answer'
        )
      // The next attempt uses the public key from this response.
      pem = result.headers?.get('x-rsa-token') ?? pem
      // The verification code is short lived, so it is answered right away.
      answer = await onChallenge(image, message)
      if (!answer) throw new Error('login failed: no verification code given')
    }
    throw new Error('login failed: too many verification code attempts')
  }

  /** Read the metadata the platform parsed out of the package. */
  async readApplicationInfo(appId) {
    const result = await this.request(`/app/info/${appId}`)
    return result.payload?.data ?? undefined
  }

  /** Start an application. */
  async start(appId) {
    return this.request(`/app/start/${appId}`, { method: 'PUT' })
  }

  /** Stop an application. */
  async stop(appId) {
    return this.request(`/app/stop/${appId}`, { method: 'PUT' })
  }

  /** Remove an application. */
  async remove(appId) {
    return this.request('/app/remove', {
      method: 'DELETE',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ app_id: appId }),
    })
  }

  /** Report whether an application is running. */
  async isRunning(appId) {
    const result = await this.request(`/app/is_running/${appId}`)
    return result.payload?.data === true
  }

  /** List the applications the platform knows about. */
  async listApplications() {
    const result = await this.request('/app/list')
    return result.payload?.data ?? []
  }
}

/**
 * Read one chunk of the package.
 *
 * The file is read through a handle so that a package of any size only costs
 * one chunk of memory.
 */
export async function readPackageChunk(handle, index, total) {
  const start = index * CHUNK_SIZE
  const length = Math.min(CHUNK_SIZE, Math.max(0, total - start))
  const buffer = Buffer.allocUnsafe(length)
  if (length === 0) return buffer
  let filled = 0
  while (filled < length) {
    const { bytesRead } = await handle.read(
      buffer,
      filled,
      length - filled,
      start + filled
    )
    if (bytesRead === 0) break
    filled += bytesRead
  }
  return filled === length ? buffer : buffer.subarray(0, filled)
}

/**
 * Upload a package in chunks and wait for the platform to parse it.
 *
 * @param {TosDeviceClient} client
 * @param {string} packagePath
 * @param {string} appId
 * @param {object} [options]
 * @param {(line: string) => void} [options.onProgress]
 * @param {() => Promise<void>} [options.relogin]  re-authenticate and retry
 */
export async function uploadPackage(client, packagePath, appId, options = {}) {
  const onProgress = options.onProgress ?? (() => {})
  const handle = await open(packagePath, 'r')
  let total = 0
  try {
    const stat = await handle.stat()
    total = stat.size
    const chunks = Math.max(1, Math.ceil(total / CHUNK_SIZE))
    const fileHash = await hashFile(packagePath)
    const timestamp = Date.now()
    onProgress(
      `package: ${total} bytes, ${chunks} chunk(s), md5 ${fileHash}`
    )

    let taskId = ''
    for (let index = 0; index < chunks; index += 1) {
      const buffer = await readPackageChunk(handle, index, total)
      let result = await uploadChunk(client, {
        buffer,
        chunks,
        index,
        total,
        timestamp,
        fileHash,
        packagePath,
        appId,
      })
      if (
        (result.status === 401 || result.status === 403) &&
        options.relogin
      ) {
        // The session expired while the upload was running. A new login is
        // the only way to continue, so the chunk is sent again afterwards.
        await options.relogin()
        result = await uploadChunk(client, {
          buffer,
          chunks,
          index,
          total,
          timestamp,
          fileHash,
          packagePath,
          appId,
        })
      }
      if (result.status !== 200)
        throw new Error(
          `chunk ${index + 1} was rejected (HTTP ${result.status}): ` +
            `${explainFailure(result.status, result.text)}`
        )
      const data = result.payload?.data
      if (data && typeof data === 'object' && data.task_id) taskId = data.task_id
      onProgress(`uploaded chunk ${index + 1}/${chunks}`)
    }
    if (!taskId) throw new Error('the platform did not return a task id')

    const info = await waitForParse(client, taskId, options)
    return { info, taskId }
  } finally {
    await handle.close()
  }
}

/** Send one chunk to the platform. */
async function uploadChunk(
  client,
  {
    buffer,
    chunks,
    index,
    total,
    timestamp,
    fileHash,
    packagePath,
    appId,
  }
) {
  const form = new FormData()
  form.append('chunks', String(chunks))
  form.append('chunk', String(index))
  form.append('total_size', String(total))
  form.append('time_stamp', String(timestamp))
  form.append('upload_path', appId)
  form.append('file_hash', fileHash)
  form.append('chunk_hash', createHash('md5').update(buffer).digest('hex'))
  form.append(
    'file',
    new Blob([buffer], { type: 'application/octet-stream' }),
    path.basename(packagePath)
  )
  return client.request('/app/install/info', {
    method: 'POST',
    body: form,
  })
}

/**
 * Wait until the platform finished parsing the uploaded package.
 */
export async function waitForParse(client, taskId, options = {}) {
  const timeoutMs = options.timeoutMs ?? 120_000
  const pollIntervalMs = options.pollIntervalMs ?? 1000
  const onProgress = options.onProgress ?? (() => {})
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
    const result = await client.request(
      `/app/install/info/status?task_id=${encodeURIComponent(taskId)}`
    )
    if (result.status !== 200) continue
    const data = result.payload?.data
    if (!data || typeof data !== 'object') continue
    if (data.complete) {
      const info = data.info ?? {}
      onProgress(
        `parsed: ${info.name} (${info.publisher}) version ${info.version}`
      )
      return info
    }
    if (data.error) throw new Error(`the platform failed to parse: ${data.error}`)
  }
  throw new Error('the platform did not finish parsing the package')
}

/**
 * Confirm the parsed package and let the platform install it.
 */
export async function confirmInstall(client, info, appId) {
  const body = buildInstallRequest(info, appId)
  const result = await client.request('/app/install/manual', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  if (result.payload?.code === false)
    throw new Error(
      'the installation was refused: ' +
        `${result.payload?.msg ?? result.text ?? explainFailure(result.status, result.text)}`
    )
  if (result.status !== 200)
    throw new Error(
      `the installation failed (HTTP ${result.status}): ` +
        explainFailure(result.status, result.text)
    )
  return result.payload?.data ?? {}
}

/**
 * Probe the installed application.
 *
 * The health endpoint is public, so the probe works without the operator
 * token. The document title proves that the served interface is the one this
 * package ships and not a leftover of an earlier installation.
 */
export async function probeRuntime({
  host,
  port = DEFAULT_APP_PORT,
  timeoutMs = 5000,
  fetchImpl,
}) {
  const impl = fetchImpl ?? globalThis.fetch
  const base = `http://${host}:${port}`
  const health = await impl(`${base}/healthz`, {
    signal: AbortSignal.timeout(timeoutMs),
  })
  const healthText = await health.text()
  const root = await impl(`${base}/`, {
    signal: AbortSignal.timeout(timeoutMs),
  })
  const html = await root.text()
  return {
    reachable: health.status === 200 || root.status === 200,
    healthStatus: health.status,
    health: healthText.slice(0, 200),
    status: root.status,
    title: extractDocumentTitle(html),
  }
}

/**
 * Wait until the installed application answers.
 */
export async function waitForRuntime(options) {
  const timeoutMs = options.timeoutMs ?? 60_000
  const pollIntervalMs = options.pollIntervalMs ?? 2000
  const deadline = Date.now() + timeoutMs
  let last
  while (Date.now() < deadline) {
    try {
      last = await probeRuntime(options)
      if (last.reachable) return last
    } catch (error) {
      last = { reachable: false, error: error.message }
    }
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs))
  }
  return last ?? { reachable: false }
}
