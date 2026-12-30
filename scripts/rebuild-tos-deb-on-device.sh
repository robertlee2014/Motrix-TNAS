#!/bin/bash
# Rebuild the TOS deb package on the TNAS device itself.
#
# The device ships every runtime artifact inside the installed package, so an
# outer-layer change (launcher, env file, nginx route, lifecycle scripts) can
# be repackaged without a separate build host: the installed payload is
# extracted, the packaging-owned files are replaced, and dpkg-deb rebuilds the
# archive. The server payload stays byte-identical to what was verified.
#
# This script performs no network operations.
#
# Usage:
#   rebuild-tos-deb-on-device.sh --packaging <dir> [--base <deb>] \
#                               [--out <deb>] [--install] [--appid <id>]
#
#   --packaging <dir>  Directory holding the packaging files, laid out like
#                      the repository's packaging/tos directory:
#                        config.ini, <appid>.lang, <appid>.env,
#                        images/icons/<appid>.svg, init.d/<appid>.service,
#                        nginx/<appid>.conf, bin/<appid>,
#                        DEBIAN/{control,preinst,postinst,prerm,postrm}
#   --base <deb>       Base package to repackage. Defaults to the newest
#                      /var/cache/apt/archives/<appid>_*.deb, then to the
#                      package currently installed (dpkg-deb cannot extract
#                      an installed package, so a cached deb is required).
#   --out <deb>        Output package. Defaults to ./<appid>_rebuilt.deb
#   --install          Install the rebuilt package and restart the service.
#   --appid <id>       Application id. Defaults to motrix-tnas.
set -euo pipefail

APPID="motrix-tnas"
PACKAGING=""
BASE=""
OUT=""
INSTALL=0

while [ "$#" -gt 0 ]; do
    case "$1" in
        --packaging) PACKAGING="${2:-}"; shift 2 ;;
        --base) BASE="${2:-}"; shift 2 ;;
        --out) OUT="${2:-}"; shift 2 ;;
        --appid) APPID="${2:-}"; shift 2 ;;
        --install) INSTALL=1; shift ;;
        -h|--help) sed -n '2,30p' "$0"; exit 0 ;;
        *) echo "unknown argument: $1" >&2; exit 2 ;;
    esac
done

if [ -z "${PACKAGING}" ]; then
    echo "--packaging is required" >&2
    exit 2
fi
if [ ! -d "${PACKAGING}" ]; then
    echo "packaging directory not found: ${PACKAGING}" >&2
    exit 2
fi
command -v dpkg-deb > /dev/null 2>&1 || {
    echo "dpkg-deb is required" >&2
    exit 1
}

if [ -z "${BASE}" ]; then
    BASE="$(ls -1t /var/cache/apt/archives/"${APPID}"_*.deb 2>/dev/null | head -1 || true)"
fi
if [ -z "${BASE}" ] || [ ! -f "${BASE}" ]; then
    echo "no base package found; pass --base <deb>" >&2
    exit 1
fi
if [ -z "${OUT}" ]; then
    OUT="./${APPID}_rebuilt.deb"
fi

WORK="$(mktemp -d)"
trap 'rm -rf "${WORK}"' EXIT

echo "base     : ${BASE}"
echo "packaging: ${PACKAGING}"
echo "output   : ${OUT}"

mkdir -p "${WORK}/stage"
dpkg-deb --extract "${BASE}" "${WORK}/stage"
dpkg-deb --control "${BASE}" "${WORK}/stage/DEBIAN"

# dpkg-deb --control writes the control scripts from the base package; the
# packaging layer owns them, so they are replaced below. md5sums would be
# stale after the replacement and the platform does not validate them.
rm -f "${WORK}/stage/DEBIAN/md5sums"
# A conffile makes dpkg prompt interactively on upgrade, which breaks the
# non-interactive TOS App Center install. The packaging layer protects
# operator-edited files with preinst/postinst instead.
rm -f "${WORK}/stage/DEBIAN/conffiles"

PAYLOAD="${WORK}/stage/usr/local/${APPID}"
CONTROL="${WORK}/stage/DEBIAN"
copy_into_payload() {
    local relative="$1"
    local source="${PACKAGING}/${relative}"
    local target="${PAYLOAD}/${relative}"
    if [ ! -f "${source}" ]; then
        echo "missing packaging file: ${relative}" >&2
        exit 1
    fi
    mkdir -p "$(dirname "${target}")"
    cp -p "${source}" "${target}"
}

copy_into_payload "config.ini"
copy_into_payload "${APPID}.lang"
copy_into_payload "${APPID}.env"
copy_into_payload "images/icons/${APPID}.svg"
copy_into_payload "init.d/${APPID}.service"
copy_into_payload "nginx/${APPID}.conf"
copy_into_payload "bin/${APPID}"
copy_into_payload "bin/ensure-nginx-route"

# The lifecycle scripts belong to DEBIAN/, not to the payload tree.
for script in control preinst postinst prerm postrm; do
    source="${PACKAGING}/DEBIAN/${script}"
    if [ ! -f "${source}" ]; then
        echo "missing packaging file: DEBIAN/${script}" >&2
        exit 1
    fi
    cp -p "${source}" "${CONTROL}/${script}"
    chmod 755 "${CONTROL}/${script}"
done
chmod 755 "${PAYLOAD}/bin/${APPID}" "${PAYLOAD}/bin/ensure-nginx-route"
chmod 644 "${CONTROL}/control"

# The packaged metadata must declare the architecture of the device.
sed -i "s/^Architecture:.*/Architecture: $(dpkg --print-architecture)/" \
    "${CONTROL}/control"

# Inherited payload artifacts (webui.bz2, the Rust fs helper) can carry the
# build machine's OS account name even though dpkg-deb --root-owner-group
# normalises outer deb ownership. Strip those traces before building.
SANITIZER="$(dirname "$0")/sanitize-tos-payload.mjs"
if [ -f "${SANITIZER}" ]; then
    if ! command -v node > /dev/null 2>&1; then
        export PATH="/usr/local/motrix-tnas/depends/node/bin:${PATH}"
    fi
    node "${SANITIZER}" "${PAYLOAD}"
fi

dpkg-deb --build --root-owner-group "${WORK}/stage" "${OUT}" > /dev/null
echo "built   : ${OUT}"
sha256sum "${OUT}"

if [ "${INSTALL}" -eq 1 ]; then
    DEBIAN_FRONTEND=noninteractive dpkg -i "${OUT}"
    systemctl restart "${APPID}.service" 2>/dev/null || true
    echo "installed; service state: $(systemctl is-active "${APPID}.service" 2>/dev/null || echo unknown)"
fi
