#!/usr/bin/env bash
# ORGFOLD-144: exercise the production ingress without building the app or binding host 80/443.
set -euo pipefail
cd "$(dirname "$0")/.."
work=$(mktemp -d)
cleanup() {
  if [ -n "${id:-}" ]; then docker rm -fv "$id" >/dev/null; fi
  rm -rf "$work"
}
id=
trap cleanup EXIT
cp deploy/sites/s3.caddy "$work/"
cat >"$work/upstreams.caddy" <<'EOF'
http://:8080, http://:8333 {
	respond "{uri}"
}
EOF

image=$(docker compose --env-file /dev/null -f compose.prod.yaml config --no-interpolate --format json caddy |
  jq -er '.services.caddy.image')
id=$(docker create --name "orgfold-redirect-${work##*/}" --cpus=1 \
  -p 127.0.0.1::80 -p 127.0.0.1::443 \
  -v "$PWD/deploy/Caddyfile:/etc/caddy/Caddyfile:ro" -v "$work:/etc/caddy/sites:ro" \
  --add-host web:127.0.0.1 --add-host s3:127.0.0.1 \
  -e APP_DOMAIN=app.localhost -e S3_PUBLIC_ENDPOINT=https://s3.localhost -e CADDY_TLS=internal "$image")
docker start "$id" >/dev/null
http=$(docker port "$id" 80)
https=$(docker port "$id" 443)
for i in {1..20}; do
  if docker exec "$id" cat /data/caddy/pki/authorities/local/root.crt >"$work/root.crt" 2>/dev/null; then break; fi
  sleep 0.25
done
test -s "$work/root.crt"

check() {
  local uri='/upload/a%20b?x=1&x=a%2Fb' host from got
  for host in app.localhost s3.localhost; do
    from="http://$host$1$uri"
    got=$("${request[@]}" -o /dev/null -w '%{http_code} %header{location}' "$from")
    echo "$from -> $got"
    [[ $got == "308 https://$host$2$uri" ]]
    [[ $("${request[@]}" -L --max-redirs 1 "$from") == "$uri" ]]
  done
}

# Standard URLs use the random loopback sockets. Custom URLs must work as returned.
request=(curl -fsS --noproxy '*' --cacert "$work/root.crt" --max-time 5 --retry 3 --retry-all-errors)
request+=(--connect-to ":80:$http" --connect-to ":443:$https")
check '' ''
docker exec -e HTTPS_PORT="${https##*:}" "$id" caddy reload --config /etc/caddy/Caddyfile
check ":${http##*:}" ":${https##*:}"
