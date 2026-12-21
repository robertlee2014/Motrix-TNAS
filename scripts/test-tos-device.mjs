#!/usr/bin/env node
/**
 * Tests for the TOS device installer.
 *
 * The installer talks to the platform application API. The tests run against
 * a stub server that reproduces the parts of the protocol the installer
 * depends on: the RSA handshake, the chunked upload, the parse poll, the
 * confirmation and the removal.
 *
 * The script needs nothing but Node.js, so it runs on any workstation and
 * inside a CI job without an installed dependency tree.
 *
 * Run with: node scripts/test-tos-device.mjs
 */

import assert from 'node:assert/strict'
import {
  constants,
  generateKeyPairSync,
  privateDecrypt,
} from 'node:crypto'
import { createServer } from 'node:http'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  APPLICATION_NAME,
  CHUNK_SIZE,
  TosDeviceClient,
  buildInstallRequest,
  confirmInstall,
  encryptPassword,
  explainFailure,
  extractDocumentTitle,
  parseInstallPath,
  probeRuntime,
  readPlatformPublicKey,
  uploadPackage,
  verifyChecksum,
} from './lib/tos-device-api.mjs'

const cases = []

function test(name, run) {
  cases.push({ name, run })
}

/** Create a temporary directory that is removed after the run. */
async function temporary() {
  return mkdtemp(path.join(os.tmpdir(), 'tos-device-api-'))
}

/** Read the whole request body into a buffer. */
async function readBody(request) {
  const parts = []
  for await (const part of request) parts.push(part)
  return Buffer.concat(parts)
}

/** Generate an RSA key pair in the encodings the platform uses. */
function generateKeyPair() {
  return generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
}

/**
 * A stand-in for the TOS platform application API.
 *
 * The stub reproduces the parts of the protocol the installer depends on:
 * the RSA handshake, the chunked upload, the parse poll and the confirmation.
 */
async function startStubPlatform({ publicKey, privateKey }) {
  const state = {
    logins: 0,
    password: undefined,
    chunks: [],
    totalChunks: 0,
    installBody: undefined,
    removeBody: undefined,
    rejectFirstChunk: false,
    blockLogin: false,
  }

  const server = createServer((request, response) => {
    void (async () => {
      const url = new URL(request.url ?? '/', 'http://localhost')
      const body = await readBody(request)
      const json = (payload, status = 200) => {
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }

      if (url.pathname === '/v2/login') {
        const payload = body.length ? JSON.parse(body.toString('utf8')) : {}
        response.setHeader(
          'x-rsa-token',
          Buffer.from(publicKey).toString('base64')
        )
        if (!payload.username) {
          // The priming request: the platform hands out the key and the
          // session, and answers 403 until the credentials are correct.
          response.setHeader(
            'set-cookie',
            'X-Csrf-Token=csrf-token-value; Path=/, TMSESSNAME=session-value; Path=/'
          )
          json({ code: false, msg: 'no credentials' }, 403)
          return
        }
        state.logins += 1
        if (state.blockLogin) {
          // Reproduces the real device after its anti-bot protection kicked
          // in: HTTP 403 with an empty body and no JSON to parse.
          response.writeHead(403, { 'content-type': 'text/plain' })
          response.end('')
          return
        }
        try {
          state.password = privateDecrypt(
            { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
            Buffer.from(payload.password ?? '', 'base64')
          ).toString('utf8')
        } catch {
          state.password = undefined
        }
        json({ code: true, data: { username: payload.username } })
        return
      }

      if (url.pathname === '/app/install/info') {
        if (state.rejectFirstChunk && state.chunks.length === 0) {
          state.rejectFirstChunk = false
          json({ code: false, msg: 'session expired' }, 403)
          return
        }
        const text = body.toString('latin1')
        const chunk = text.match(/name="chunk"\r\n\r\n(\d+)/)
        const chunks = text.match(/name="chunks"\r\n\r\n(\d+)/)
        if (chunk) state.chunks.push(Number(chunk[1]))
        if (chunks) state.totalChunks = Number(chunks[1])
        json({ code: true, data: { task_id: 'task-1' } })
        return
      }

      if (url.pathname === '/app/install/info/status') {
        const complete = state.chunks.length >= state.totalChunks
        json({
          code: true,
          data: complete
            ? {
                complete: true,
                info: {
                  id: 'motrix-tnas',
                  name: APPLICATION_NAME,
                  publisher: 'Robert Lee',
                  version: '2.7.1',
                  install_path: '/Volume1/motrix-tnas',
                  path: 'http://${ip}:16802',
                },
              }
            : { complete: false },
        })
        return
      }

      if (url.pathname === '/app/install/manual') {
        state.installBody = JSON.parse(body.toString('utf8'))
        json({ code: true, data: {} })
        return
      }

      if (url.pathname === '/app/remove') {
        state.removeBody = JSON.parse(body.toString('utf8'))
        json({ code: true, data: {} })
        return
      }

      if (url.pathname.startsWith('/app/info/')) {
        json({
          code: true,
          data: {
            id: 'motrix-tnas',
            name: APPLICATION_NAME,
            publisher: 'Robert Lee',
            version: '2.7.1',
            install_path: '/Volume1/motrix-tnas',
            path: 'http://${ip}:16802',
          },
        })
        return
      }

      if (url.pathname === '/app/is_running/motrix-tnas') {
        json({ code: true, data: true })
        return
      }

      json({ code: false, msg: 'unknown endpoint' }, 404)
    })()
  })

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('the stub platform did not get a port')
  return {
    server,
    baseUrl: `http://127.0.0.1:${address.port}`,
    state,
  }
}

/** Close a stub server. */
function stopServer(server) {
  return new Promise((resolve) => server.close(() => resolve()))
}

test('a base64 encoded PEM is read back into a usable key', () => {
  const { publicKey } = generateKeyPair()
  const parsed = readPlatformPublicKey(
    Buffer.from(publicKey).toString('base64')
  )
  assert.equal(parsed.key.asymmetricKeyType, 'rsa')
})

test('an empty public key is refused', () => {
  assert.throws(
    () => readPlatformPublicKey(Buffer.from('').toString('base64')),
    /empty public key/
  )
})

test('the password is encrypted so that only the private key reads it', () => {
  const { publicKey, privateKey } = generateKeyPair()
  const encrypted = encryptPassword(
    Buffer.from(publicKey).toString('base64'),
    'tnastnas'
  )
  const decrypted = privateDecrypt(
    { key: privateKey, padding: constants.RSA_PKCS1_PADDING },
    Buffer.from(encrypted, 'base64')
  ).toString('utf8')
  assert.equal(decrypted, 'tnastnas')
})

test('the document title of a page is read', () => {
  assert.equal(
    extractDocumentTitle('<html><head><title>Motrix for TNAS</title></head>'),
    'Motrix for TNAS'
  )
  assert.equal(
    extractDocumentTitle('<html><head></head></html>'),
    undefined
  )
})

test('an install path is reduced to its volume', () => {
  assert.equal(parseInstallPath('/Volume1/motrix-tnas'), '/Volume1')
  assert.equal(parseInstallPath(''), '')
  assert.equal(parseInstallPath(undefined), '')
})

test('the confirmation body is built from the parsed metadata', () => {
  assert.deepEqual(
    buildInstallRequest(
      { id: 'motrix-tnas', install_path: '/Volume6/motrix-tnas' },
      'motrix-tnas'
    ),
    {
      app_id: 'motrix-tnas',
      install_path: '/Volume6',
      upload_path: 'motrix-tnas',
    }
  )
})

test('the platform failures that were seen on a device are explained', () => {
  assert.match(explainFailure(502), /Application\.sock/)
  assert.match(explainFailure(403), /refused/)
  assert.match(explainFailure(500), /HTTP 500/)
})

test('a package that matches its checksum is accepted', async () => {
  const root = await temporary()
  try {
    const packagePath = path.join(root, 'motrix-tnas_x86_64.deb')
    const checksumPath = `${packagePath}.sha256`
    await writeFile(packagePath, 'package bytes')
    const { createHash } = await import('node:crypto')
    const digest = createHash('sha256')
      .update('package bytes')
      .digest('hex')
    await writeFile(checksumPath, `${digest}  motrix-tnas_x86_64.deb\n`)
    assert.equal(await verifyChecksum(packagePath, checksumPath), digest)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a package that does not match its checksum is refused', async () => {
  const root = await temporary()
  try {
    const packagePath = path.join(root, 'motrix-tnas_x86_64.deb')
    const checksumPath = `${packagePath}.sha256`
    await writeFile(packagePath, 'package bytes')
    await writeFile(
      checksumPath,
      `${'0'.repeat(64)}  motrix-tnas_x86_64.deb\n`
    )
    await assert.rejects(
      verifyChecksum(packagePath, checksumPath),
      /checksum does not match/
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a 403 with an empty login body is not mistaken for a login', async () => {
  const { publicKey, privateKey } = generateKeyPair()
  const platform = await startStubPlatform({ publicKey, privateKey })
  try {
    platform.state.blockLogin = true
    const client = new TosDeviceClient({
      baseUrl: platform.baseUrl,
      username: 'robert-lee',
      password: 'tnastnas',
    })
    await assert.rejects(() => client.login(), /403|unexpected response/)
  } finally {
    await stopServer(platform.server)
  }
})

test('the installer logs in, uploads, parses and confirms a package', async () => {
  const { publicKey, privateKey } = generateKeyPair()
  const platform = await startStubPlatform({ publicKey, privateKey })
  const root = await temporary()
  try {
    const packagePath = path.join(root, 'motrix-tnas_x86_64.deb')
    // More than one chunk, so the chunking itself is exercised.
    await writeFile(packagePath, Buffer.alloc(CHUNK_SIZE + 4096, 7))

    const client = new TosDeviceClient({
      baseUrl: platform.baseUrl,
      username: 'robert-lee',
      password: 'tnastnas',
    })
    await client.login()
    assert.equal(platform.state.password, 'tnastnas')

    const { info } = await uploadPackage(
      client,
      packagePath,
      'motrix-tnas',
      { pollIntervalMs: 5, timeoutMs: 10_000 }
    )
    assert.deepEqual(platform.state.chunks, [0, 1])
    assert.equal(platform.state.totalChunks, 2)
    assert.equal(info.name, APPLICATION_NAME)

    await confirmInstall(client, info, 'motrix-tnas')
    assert.deepEqual(platform.state.installBody, {
      app_id: 'motrix-tnas',
      install_path: '/Volume1',
      upload_path: 'motrix-tnas',
    })
  } finally {
    await stopServer(platform.server)
    await rm(root, { recursive: true, force: true })
  }
})

test('the installer logs in again when the session expired', async () => {
  const { publicKey, privateKey } = generateKeyPair()
  const platform = await startStubPlatform({ publicKey, privateKey })
  platform.state.rejectFirstChunk = true
  const root = await temporary()
  try {
    const packagePath = path.join(root, 'motrix-tnas_x86_64.deb')
    await writeFile(packagePath, Buffer.alloc(1024, 7))

    const client = new TosDeviceClient({
      baseUrl: platform.baseUrl,
      username: 'robert-lee',
      password: 'tnastnas',
    })
    await client.login()
    const loginsBefore = platform.state.logins
    await uploadPackage(client, packagePath, 'motrix-tnas', {
      pollIntervalMs: 5,
      timeoutMs: 10_000,
      relogin: async () => {
        await client.login()
      },
    })
    assert.ok(platform.state.logins > loginsBefore)
    assert.deepEqual(platform.state.chunks, [0])
  } finally {
    await stopServer(platform.server)
    await rm(root, { recursive: true, force: true })
  }
})

test('the application is removed through the platform API', async () => {
  const { publicKey, privateKey } = generateKeyPair()
  const platform = await startStubPlatform({ publicKey, privateKey })
  try {
    const client = new TosDeviceClient({
      baseUrl: platform.baseUrl,
      username: 'robert-lee',
      password: 'tnastnas',
    })
    await client.login()
    await client.remove('motrix-tnas')
    assert.deepEqual(platform.state.removeBody, { app_id: 'motrix-tnas' })
  } finally {
    await stopServer(platform.server)
  }
})

test('the runtime probe reports the application and its title', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/healthz') {
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ ok: true }))
      return
    }
    response.writeHead(200, { 'content-type': 'text/html' })
    response.end(
      '<!doctype html><html><head><title>Motrix for TNAS</title></head></html>'
    )
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('the stub application did not get a port')
  try {
    const probe = await probeRuntime({
      host: '127.0.0.1',
      port: address.port,
    })
    assert.equal(probe.reachable, true)
    assert.equal(probe.title, 'Motrix for TNAS')
  } finally {
    await stopServer(server)
  }
})

test('the runtime probe reports an application that does not answer', async () => {
  const server = createServer((_request, response) => {
    response.writeHead(503)
    response.end()
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (!address || typeof address === 'string')
    throw new Error('the stub application did not get a port')
  try {
    const probe = await probeRuntime({
      host: '127.0.0.1',
      port: address.port,
    })
    assert.equal(probe.reachable, false)
    assert.equal(probe.title, undefined)
  } finally {
    await stopServer(server)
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

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main()
}

export { main }
