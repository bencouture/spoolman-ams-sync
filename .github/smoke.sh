#!/bin/sh
set -eu
image=${1:-sync}
name=ams-smoke-$$
dir=$(mktemp -d)
trap 'docker rm -f "$name" >/dev/null 2>&1 || true; docker volume rm "$name" >/dev/null 2>&1 || true; rm -rf "$dir"' EXIT
openssl rand -hex 32 > "$dir/key"
openssl rand -hex 32 > "$dir/secret"
cp .github/smoke-provider.mjs "$dir/provider.mjs"
origin=http://127.0.0.1:18080
docker run -d --name "$name" -p 127.0.0.1:19464:9464 -p 127.0.0.1:18080:8080 \
  -v "$name:/data" -v "$dir/key:/key:ro" -v "$dir/secret:/secret:ro" -v "$dir/provider.mjs:/provider.mjs:ro" \
  -e ADMIN_ORIGIN="$origin" -e ADMIN_BIND=0.0.0.0 -e ADMIN_SECRET_FILE=/secret -e DATA_KEY_FILE=/key \
  -e NODE_OPTIONS=--import=/provider.mjs -e SPOOLMAN_URL=http://spoolman:8000 "$image"
ready() {
  curl -fsS --retry 8 --retry-all-errors --retry-delay 1 "$origin/" | grep 'Add Bambu account'
  curl -fsS 127.0.0.1:19464/metrics | grep ams_connected_printers
}
post() {
  curl -fsS -c "$dir/cookies" -b "$dir/cookies" -H "Origin: $origin" -H 'Content-Type: application/json' "$@" "$origin/api"
}
ready
post -d "{\"action\":\"unlock\",\"secret\":\"$(cat "$dir/secret")\"}"
csrf=$(post -d '{"action":"list"}' | node -p 'JSON.parse(require("fs").readFileSync(0)).csrf')
post -H "X-CSRF-Token: $csrf" -d '{"action":"login","region":"global","account":"smoke","password":"dummy"}'
docker restart "$name"
ready
test "$(docker logs "$name" | grep -c smoke-discovered)" = 2
docker stop "$name"
test "$(docker inspect -f '{{.State.ExitCode}}' "$name")" = 0
