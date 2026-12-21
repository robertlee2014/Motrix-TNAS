# Installing Motrix for TNAS on a TOS 7 device

This document describes the flow that installs `motrix-tnas` on a TNAS through
the **official platform application API**. It needs no SSH session, no `dpkg`
run by hand and no manual steps on the device.

The installer is a script in this repository. It does three things: it logs
in, it uploads the package, and it confirms the installation.

| | |
|---|---|
| Installer | `scripts/install-tos-device.mjs` |
| Protocol layer | `scripts/lib/tos-device-api.mjs` |
| Runtime requirement | Node.js 18 or newer, no third-party dependencies |
| Package | `release/tos/<platform>/motrix-tnas_<platform>.deb` |

---

## 1. Prerequisites

| Item | Requirement |
|---|---|
| Device | TNAS / TOS 7.0 or newer, x86_64 or aarch64 |
| Account | A device account that may install applications (default `robert-lee`) |
| Package | The `.deb` for the device architecture and its `.sha256` file |
| Network | The workstation can reach the web port `8181` of the device |

The architecture and the package go together like this:

| Device architecture | `--platform` | Package |
|---|---|---|
| x86_64 | `x86_64` | `release/tos/x86_64/motrix-tnas_x86_64.deb` |
| ARM64 | `aarch64` | `release/tos/aarch64/motrix-tnas_aarch64.deb` |

---

## 2. The whole install in one command

```bash
export TOS_PASSWORD='<the password of the device account>'

pnpm run install:tos -- \
  --host 192.168.3.50 \
  --platform x86_64
```

Without `--package` the installer looks for the package in three places, based
on `--platform`: `release/tos/<platform>/` in the current directory,
`release/tos/<platform>/` under the repository root, and `release/tos/<platform>/`
one level above the repository root.

The password is read from the environment only. It never appears in the
command line, in the process list or in the shell history.

The installer then:

1. logs in (and answers a graphical challenge when the platform asks for one)
2. verifies the SHA-256 of the package
3. uploads it in 10 MB chunks
4. waits for the platform to parse the application metadata
5. confirms the installation with `/app/install/manual`
6. polls the application port until the service answers

On success it prints:

```text
  parsed: Motrix for TNAS (Robert Lee) version 2.7.1
  confirming on /Volume1
  the package is installed
  the application answers on port 16802 (Motrix for TNAS)
  open http://192.168.3.50:16802/ to reach it
```

---

## 3. Command reference

### 3.1 `install` (the default command)

Uploads and installs the package.

| Option | Default | Meaning |
|---|---|---|
| `--host` | required | Device address |
| `--port` | `8181` | Platform web port |
| `--username` | `robert-lee` | Account on the device |
| `--package` | found automatically | Path of the `.deb` |
| `--platform` | `x86_64` | Package architecture, `aarch64` for ARM |
| `--checksum` | `<package>.sha256` | Checksum file |
| `--app-id` | `motrix-tnas` | Application identifier |
| `--app-port` | `16802` | Application port, used for the probe |
| `--timeout` | `300` | Seconds to wait for the platform |
| `--json` | off | Print the result as JSON |

### 3.2 `status`

Reports what the platform knows about the installation.

```bash
pnpm run install:tos:status -- --host 192.168.3.50
```

### 3.3 `verify`

The acceptance check. It reads the platform state and the running
application.

```bash
pnpm run install:tos:verify -- --host 192.168.3.50
```

It checks four things: the application is installed, the platform reports the
service as running, the application answers on port `16802`, and the document
title is `Motrix for TNAS`. Any failure ends the command with a non-zero exit
code.

### 3.4 `uninstall`

Removes the application through the platform API, which is the equivalent of
`dpkg --purge` on the device.

```bash
pnpm run install:tos:uninstall -- --host 192.168.3.50
```

The business data in the shared download folder is left untouched.

---

## 4. The graphical challenge

The platform asks for a graphical verification code after too many failed
password attempts. When that happens the installer:

1. saves the challenge image into the temporary directory and prints the path
2. waits for the code on the terminal
3. submits the code and retries the login

The code lives for about twenty seconds. A stale code is answered with a new
image, and the login is retried up to eight times.

An unattended run can hand the answer in through the environment:

```bash
export TOS_VERIFY_CODE=8F3K
pnpm run install:tos -- --host 192.168.3.50
```

---

## 5. Platform API at a glance

The endpoints the installer uses:

| Purpose | Call |
|---|---|
| Log in | `POST /v2/login`, body `{username, password}`, the password encrypted with RSA/ECB/PKCS1v1.5 using the public key from the `X-Rsa-Token` response header, base64 encoded |
| Upload a chunk | `POST /app/install/info`, multipart with the fields `chunks` / `chunk` / `total_size` / `time_stamp` / `upload_path` / `file_hash` / `chunk_hash` / `file` |
| Parse status | `GET /app/install/info/status?task_id=<id>` |
| Confirm the install | `POST /app/install/manual`, body `{app_id, install_path, upload_path}` |
| Application details | `GET /app/info/<appid>` |
| Is it running | `GET /app/is_running/<appid>` |
| Start / stop | `PUT /app/start/<appid>` / `PUT /app/stop/<appid>` |
| Uninstall | `DELETE /app/remove`, body `{"app_id": "<appid>"}` |

Every `/app/*` request carries the `X-Csrf-Token` header with the cookie value
the platform hands out during the login.

The platform takes care of unpacking the package, creating the `motrix-tnas`
account, registering the systemd unit, creating the desktop shortcut (one
`.oexe` per language), replacing `${ip}` and starting the service.

---

## 6. Troubleshooting

| Symptom | Cause and correction |
|---|---|
| `the platform answered HTTP 502` | `Application.sock` became a stale inode and nginx cannot reach it. Restart the `application` service on the device so the socket is rebuilt, then run the installer again |
| `the platform refused the request` (403) | The session expired or the account may not install applications. The installer logs in again once during the upload; if it still fails, check the account rights |
| `login failed: ... verification code` | The platform asked for a code, see section 4 |
| `the platform did not hand out a public key` | The request never reached the platform. Check that `--port` matches the web port of the device |
| `the application does not answer on port 16802` | The package is installed but the service does not start. Run `journalctl -u motrix-tnas` on the device |
| `the document title is ... expected "Motrix for TNAS"` | Something else answers on that port, or an older version is still running. Uninstall and install again |
| `the checksum does not match` | The package and the checksum file come from different builds. Build the package again and upload that one |

> The write operations of `systemctl` (`daemon-reload`, `restart`) ask for an
> interactive authentication on the device, because `polkit-agent-helper-1` is
> not setuid. The platform endpoints `/app/start` and `/app/stop` work around
> that.

---

## 7. Acceptance checklist

| # | Check | How |
|---|---|---|
| 1 | The package is registered | `dpkg -l motrix-tnas` shows `ii` |
| 2 | The service runs | `systemctl is-active motrix-tnas`, or the application page of the platform shows it running |
| 3 | The port listens | `ss -lntp \| grep 16802` |
| 4 | The desktop shortcut exists | `/Volume<N>/@desktop/Motrix for TNAS.<lang>.oexe` |
| 5 | The shared folder exists | `/Volume<N>/motrix-tnas/downloads` is present and writable |
| 6 | The title is right | Open `http://<ip>:16802/` and check that the tab reads `Motrix for TNAS` |
| 7 | The authentication works | The API answers 401 while locked; the default password `tnastnas` unlocks it |
| 8 | A real download works | Add a task and confirm that the file lands in the shared folder |

Items 1, 2, 4 and 5 need a shell on the device. `pnpm run install:tos:verify`
covers part of 3, 6 and 7; the rest is confirmed in the browser.

---

## 8. Related documents

| File | Content |
|---|---|
| `packaging/tos/README.md` | The application itself: ports, data directory, permission declaration, uninstalling |
| `packaging/tos/ARM-PORTING.md` | The details of the ARM64 cross build |
| `packaging/tos/FORK-UPDATE.md` | How to follow upstream updates |
| `docs/TOS-PORTING-PLAN.md` | The full porting plan and the verification log |
