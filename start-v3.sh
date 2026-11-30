#!/bin/sh
set -eu
cd "$(dirname "$0")"
if ! command -v python3 >/dev/null 2>&1; then
    printf '%s\n' '[V3] Install Python 3.12 or newer.' >&2
    exit 1
fi
exec python3 -m backend.bootstrap "$@"
