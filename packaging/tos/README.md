# Motrix for TNAS

Motrix is a clean, full-featured download manager for HTTP, FTP, BitTorrent and
magnet links. This package installs the Motrix **server** as a native TOS 7
service, together with its web interface and the bundled download engine.

| | |
|---|---|
| Application name | Motrix for TNAS |
| Publisher | Robert Lee |
| Package name | `motrix-tnas` (Debian package name, cannot contain spaces) |
| Version | 2.7.1 |

The package is a single Deb package in the TOS 7 single-package mode. Every
runtime dependency — the Node.js runtime, the `aria2` engine and the
filesystem helper — is bundled inside the package, so **nothing is downloaded
at install time**.

## Installing on the device

The package is installed through the **official platform application API**, so
no SSH session and no manual `dpkg` run is needed:

```bash
export TOS_PASSWORD='<the password of the device account>'

pnpm run install:tos -- --host 192.168.3.50 --platform x86_64
```

The installer logs in, verifies the checksum of the package, uploads it in
chunks, confirms the installation and then checks that the service answers.
The full guide, including the uninstall and the acceptance checklist, is in
[INSTALL.md](./INSTALL.md) (中文版：[INSTALL.zh-CN.md](./INSTALL.zh-CN.md)).

| Command | Purpose |
|---|---|
| `pnpm run install:tos` | Upload and install the package |
| `pnpm run install:tos:status` | Report the state the platform holds |
| `pnpm run install:tos:verify` | Check that the application answers |
| `pnpm run install:tos:uninstall` | Remove the application |

## Accessing the application

The desktop icon opens the web interface in a new browser tab through the
platform's generic proxy channel, which TNAS Online also forwards to the device:

```text
http://<nas-ip>:8181/v2/proxy/motrix-tnas/
```

The package symlinks `nginx/motrix-tnas.conf` into `/etc/nginx/conf.d/` at
install time and removes it on purge. The fragment declares two locations
pointing at the same backend (`127.0.0.1:16802`): `^~ /v2/proxy/motrix-tnas/`
(the published route, protected from the platform's regex `^/v2/` location) and
`^~ /motrix-tnas/` (direct/legacy portal route). The server still listens on
port `16802`, so `http://<nas-ip>:16802/` also keeps working as a direct entry
point. `X-Forwarded-Proto $scheme` is set so HTTPS WebSocket upgrades and
Secure cookies work behind TNAS Online. A plain proxy is used instead of the
platform socket mode because the upstream NAS identity schema is a closed enum
and TOS exposes no session-validation API; a plain proxy leaves the upstream
source untouched.
The route does **not** inherit the TOS login session — the Web UI is still
unlocked with its own operator token.

The application protects its own control plane with an **operator token**, a
machine-owner credential that unlocks the Web UI.

| | |
|---|---|
| Default password | `tnastnas` |
| Where it is stored | `/usr/local/motrix-tnas/data/operator-token` (mode `0600`) |

The launcher writes the default password to the token file on the first start,
so a fresh installation can be unlocked straight away. An existing token is
never overwritten, so a password you change yourself survives every restart and
every upgrade.

To read the current password:

```bash
sudo cat /usr/local/motrix-tnas/data/operator-token
```

Paste it into the unlock screen. Change it from **Settings → Advanced →
Access password**, or from the command line:

```bash
cd /usr/local/motrix-tnas/depends/server
MOTRIX_DATA_DIR=/usr/local/motrix-tnas/data PORT=16802 \
  ./depends/node/bin/node dist/server/motrix-admin.mjs token set
```

> The default password is a convenience for a private NAS. Change it before
> the application is reachable from other devices on the network.
> To ship a different default, change `MOTRIX_TOS_DEFAULT_TOKEN` in
> `motrix-tnas.env` before the first start.

> TOS does not authenticate traffic that reaches an application port directly,
> so the application authenticates it itself. Access therefore requires the
> operator token, not the NAS account.

## Download folder

Downloads are written to a shared folder that appears in the TNAS file manager
and over SMB:

```text
/Volume<N>/motrix-tnas/downloads
```

The launcher discovers the real volume at startup and creates the folder with
the platform helper `ter_share_add` when it is missing, so the volume number
never appears in any configuration file.

By default every writable `/Volume<N>` root is an allowed save directory, so
the folder picker in the Web UI can reach any data volume. `postinst` grants
the `motrix-tnas` account write access to each volume root as root, and the
launcher builds `MOTRIX_ALLOWED_SAVE_DIRS` at runtime from the roots that are
actually writable. Folders created directly under a volume root work
immediately.

TOS shared folders (for example `public`, `Media`, `Download`) are separate
btrfs subvolumes whose permissions are owned by the platform. A plain ACL on
such a subvolume is not honoured by the kernel. To save into one, grant this
application write access in the TOS shared-folder settings.

To narrow the scope, set explicit values in
`/usr/local/motrix-tnas/motrix-tnas.env` (colon-separated for the allowed
list) and restart the service:

```ini
MOTRIX_DEFAULT_SAVE_DIR=/Volume1/motrix-tnas/downloads
MOTRIX_ALLOWED_SAVE_DIRS=/Volume1:/Volume2:/Volume3
```

## Permission declaration

| Permission | Justification |
|---|---|
| Network: Port `8181` (platform nginx) | Web interface routes `/v2/proxy/motrix-tnas/` and `/motrix-tnas/`, proxied to the app |
| Network: Port `16802` | Web interface, operator API and event stream (direct entry) |
| Network: Port `16801` | MDXP client pairing listener (loopback by default) |
| File System: `/usr/local/motrix-tnas/data` | Task database, settings, operator token, plugin state. Access is granted with an ACL entry, because TOS refuses ownership changes |
| File System: `/usr/local/motrix-tnas/logs` | Rotated application logs |
| File System: `/usr/local/motrix-tnas/depends` | Read-only bundled runtime and engine |
| User: `motrix-tnas` (system user) | Isolated service execution; the platform creates the account |
| Shared Folder: `downloads` (read-write) | Completed and in-progress downloads |

The application runs as the dedicated `motrix-tnas` account with a read-only
system view. It never runs as root and never writes to `/etc`, `/boot` or
`/usr`.

## Application-declared runtime file manifest

Every file and directory the application creates while running:

| Path | Purpose | Format | Created When | Growth Bound / Rotation | Lifecycle |
|---|---|---|---|---|---|
| `data/motrix.db` | Task database, settings, plugin state, activity log | SQLite | On first start | Grows with task count; WAL checkpointed | Persistent — survives restart and upgrade |
| `data/operator-token` | Machine-owner credential for the control plane | Text, one line | On first start | Fixed size | Persistent — survives restart and upgrade |
| `data/settings.json` | Resolved application settings | JSON | On first start, rewritten on change | < 1 MB | Persistent — survives restart and upgrade |
| `data/aria2.session` | Engine session state for resume support | Text | On engine start | < 10 MB | Persistent — survives restart and upgrade |
| `data/aria2-owner.json` | Engine process ownership record | JSON | On engine start | Fixed size | Persistent — regenerated on start |
| `data/tracker.json` | Tracker subscription store | JSON | On first start | < 1 MB | Persistent — survives restart and upgrade |
| `data/plugin-security.json` | Cached plugin provenance and trust decisions | JSON | On first start | < 1 MB | Regenerable — safe to delete |
| `data/secrets.lockbox` | Encrypted plugin secret key | Binary | On first start | 32 bytes | Persistent — survives restart and upgrade |
| `data/torrents/` | Torrent metadata cache | Binary | On torrent download | Bounded by the torrent count | Regenerable — safe to delete |
| `data/media/` | Media metadata for composed downloads | Binary | On media download | Bounded by the task count | Regenerable — safe to delete |
| `data/media-selections/` | Pending media selection records | JSON | On media download | Bounded by the task count | Regenerable — safe to delete |
| `data/plugins/` | Installed plugins, state and audit log | Mixed | On plugin install | Bounded by installed plugins | Persistent — survives restart and upgrade |
| `data/plugin-audit/` | Plugin hook audit trail | NDJSON | On plugin hook execution | Append-only; pruned by the plugin runtime | Persistent — survives restart and upgrade |
| `data/binaries/` | Verified helper binaries installed on demand (for example FFmpeg) | Binary | On demand | Bounded by the installed tools | Regenerable — safe to delete |
| `data/bridge/` | Client pairing registry, bridge state and server instance id | JSON | On first client pairing | < 1 MB | Persistent — survives restart and upgrade |
| `data/.motrix-server-bridge-owner.json` | Bridge ownership record | JSON | On start | Fixed size | Persistent — regenerated on start |
| `data/geoip/` | GeoIP database cache | Binary | On first GeoIP lookup | ~10 MB | Regenerable — safe to delete |
| `data/home/` | Runtime home directory for the service account | Directory | On first start | Small | Temporary — regenerated on demand |
| `data/tmp/` | Temporary files, media segments, in-progress parts | Mixed | On demand | Capped by available space; entries removed when the job ends | Temporary — cleaned automatically |
| `data/downloads/` | Download fallback used only when no shared folder is provisioned | Mixed | On download | Bounded by the storage pool | Regenerable — safe to delete |
| `logs/` | Directory reserved for rotated file logs; the service currently logs to the journal | Directory | At install time | Empty unless file logging is enabled | Removed on purge |
| `/Volume<N>/motrix-tnas/downloads/` | Completed and in-progress downloads | Mixed | On download | Bounded by the storage pool | **User business data — never deleted automatically** |

The systemd journal also records the service stdout and stderr:

```bash
journalctl -u motrix-tnas
```

## Uninstalling

From the workstation, through the platform API:

```bash
export TOS_PASSWORD='<the password of the device account>'
pnpm run install:tos:uninstall -- --host 192.168.3.50
```

On the device itself:

```bash
sudo dpkg --purge motrix-tnas
```

The application stops, the runtime data and logs are removed, and the shared
download folder is left untouched. The operator token is deleted with the
runtime data, so save it before removing the package if the task list matters.

## Building from source

The package is built on Linux with the matching architecture. The Server
application must be staged first:

```bash
pnpm install --frozen-lockfile
pnpm run fetch:engine -- --platform linux --arch x64
MOTRIX_SKIP_ELECTRON_REBUILD=1 pnpm run build:server
pnpm run stage:server -- --platform linux --arch x64 --libc gnu --strict
pnpm run build:tos -- --platform x86_64
```

Replace `x64` with `arm64` and `x86_64` with `aarch64` for an ARM device.
Each build produces one package for one architecture and contains only its own
architecture's binaries. The build derives the package architecture and the
`config.ini` platform field from the target, so the two can never disagree.

On an x86_64 host, the ARM64 package additionally needs the filesystem helper
compiled for the target, because the upstream helper build follows the host:

```bash
rustup target add aarch64-unknown-linux-musl
pnpm run build:tos:cross -- --platform linux --arch arm64
```

That helper compiles the target binary with the linker that ships with the Rust
toolchain. The system linker cannot link a foreign architecture, and the
helper avoids installing a separate cross toolchain for that reason. Run it
before `stage:server`, because the staging step looks for the helper under the
target architecture directory.

The build verifies the staged Server payload, checks the pinned Node.js
checksums, verifies that every bundled executable matches the target
architecture and runs on the TOS 7 userland, and validates the finished
package against the TOS specification before reporting success.

## Troubleshooting

| Symptom | Correction |
|---|---|
| The service does not start | `journalctl -u motrix-tnas` — the launcher reports a missing runtime or unwritable data directory |
| The unlock screen rejects the token | Read the current file; a token copied from another deployment never works. Wait one minute after repeated failures |
| Downloads are rejected | The chosen directory is outside `MOTRIX_ALLOWED_SAVE_DIRS`; check the value in `motrix-tnas.env` |
| Selecting a shared folder fails with "not writable" | TOS shared folders are platform-owned btrfs subvolumes: grant this application write access in the TOS shared-folder settings, or use a folder created directly under a volume root |
| The bundled engine fails to run | Confirm `ldd /usr/local/motrix-tnas/depends/server/bin/aria2c` reports no missing library on the target system |
