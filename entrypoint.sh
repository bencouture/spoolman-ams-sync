#!/bin/sh
set -eu

if [ "$(id -u)" = 0 ]; then
  exec su-exec "${PUID:-99}:${PGID:-100}" "$@"
fi

if [ -n "${PUID:-}${PGID:-}" ]; then
  echo 'PUID and PGID require the container to start as root' >&2
  exit 1
fi
exec "$@"
