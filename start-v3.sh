#!/bin/sh
set -eu
cd "$(dirname "$0")"

version=$(node --version 2>/dev/null || true)
major=${version#v}
major=${major%%.*}
if [ "$major" -ge 24 ] 2>/dev/null; then
    exec node scripts/start-v3.cjs "$@"
fi

if [ "$(uname -s)" != Linux ]; then
    printf '%s\n' '[V3] Install Node.js 24 or newer to run this launcher on this operating system.' >&2
    exit 1
fi

case "$(uname -m)" in
    x86_64)
        arch=x64
        digest=60e3b0a8500819514aca603487c254298cd776de0698d3cd08f11dba5b8289a8
        ;;
    aarch64|arm64)
        arch=arm64
        digest=6b0863fb9f627bf4a6c5948dce1de4398174a2e05dbe717503d828e211ca01f0
        ;;
    *)
        printf '%s\n' '[V3] Install Node.js 24 or newer for this architecture.' >&2
        exit 1
        ;;
esac

version=24.11.1
distribution="node-v$version-linux-$arch"
runtime="$(pwd -P)/.runtime-v3"
node="$runtime/$distribution/bin/node"
if [ ! -x "$node" ]; then
    mkdir -p "$runtime"
    stage=$(mktemp -d "$runtime/node-download.XXXXXX")
    trap 'rm -rf -- "$stage"' EXIT
    trap 'exit 1' HUP INT TERM
    archive="$stage/$distribution.tar.xz"
    url="https://nodejs.org/dist/v$version/$distribution.tar.xz"
    printf '[V3] Downloading Node.js %s…\n' "$version" >&2
    if command -v curl >/dev/null 2>&1; then
        curl --fail --silent --show-error --location --retry 2 --connect-timeout 15 --output "$archive" "$url"
    elif command -v wget >/dev/null 2>&1; then
        wget --quiet --tries=3 --timeout=30 --output-document="$archive" "$url"
    else
        printf '%s\n' '[V3] Install Node.js 24 or newer, or install curl or wget to download it.' >&2
        exit 1
    fi
    actual=$(sha256sum < "$archive")
    if [ "${actual%% *}" != "$digest" ]; then
        printf '%s\n' '[V3] Node.js download failed SHA-256 verification.' >&2
        exit 1
    fi
    tar -xJf "$archive" -C "$stage"
    if ! mv -T "$stage/$distribution" "$runtime/$distribution" 2>/dev/null && [ ! -x "$node" ]; then
        printf '%s\n' '[V3] Could not install the local Node.js runtime.' >&2
        exit 1
    fi
    rm -rf -- "$stage"
    trap - EXIT HUP INT TERM
fi
PATH="$(dirname "$node"):$PATH"
export PATH
exec "$node" scripts/start-v3.cjs "$@"
