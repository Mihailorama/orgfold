#!/usr/bin/env bash
# Production rehearsal on this machine (docs/deploy.md "Rehearsal"): the real deploy path with a
# throwaway age key, Caddy's internal CA on 127.0.0.1:28080/28443 and DEPLOY_HOST=local.
#   v1 deploy -> v2 upgrade (adds an expand migration) -> rollback to v1 (runs on the expanded
#   schema) -> v3 with a failing migration (stopped before anything restarts, v1 keeps serving).
# Tears everything down at the end; KEEP=1 leaves the stack running for inspection.
set -euo pipefail
cd "$(dirname "$0")/.."
for tool in sops age-keygen docker curl jq ss; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done
HTTP_PORT=${HTTP_PORT:-28080}
HTTPS_PORT=${HTTPS_PORT:-28443}
PUSHGATEWAY_PORT=${PUSHGATEWAY_PORT:-28091} # backup overlay (loopback)
PROJECT=${PROJECT:-saas-deploy-rehearsal}
REPO=localhost:28501/$PROJECT
for p in "$HTTP_PORT" "$HTTPS_PORT" "$PUSHGATEWAY_PORT"; do
  if [ -n "$(ss -ltnH "sport = :$p")" ]; then echo "port $p is in use: abort" >&2; exit 1; fi
done

work=$(mktemp -d)
server=$work/server
cleanup() {
  local rc=$?
  if [ -f "$work/registry" ]; then docker rm -f "$(cat "$work/registry")" >/dev/null || true; fi
  [ "$rc" = 0 ] || [ ! -f "$server/.env" ] || (cd "$server" && docker compose logs --tail 40) || true
  [ "${KEEP:-}" = 1 ] && { echo "kept: $server (docker compose down -v there)"; return; }
  if [ -f "$server/.env" ]; then (cd "$server" && docker compose down -v --remove-orphans -t 5) || true; fi
  for v in v1 v2 v3; do docker image rm -f "$REPO"/{api,worker,web}:$v >/dev/null 2>&1 || true; done
  rm -rf "$work"
}
trap cleanup EXIT
step() { printf '\n=== %s\n' "$*"; }
in_server() { (cd "$server" && "$@"); }
sql() { in_server docker compose exec -T postgres psql -U postgres -d app -tAc "$1"; }
# DEPLOY_HOST=local pins images by image ID (scripts/deploy.mjs).
digest_of() { docker image inspect --format '{{.Id}}' "$REPO/$1"; }
expect_api() {
  local got want
  got=$(in_server docker compose ps --format '{{.Image}}' api)
  want=$(digest_of "api:$1")
  [ "$got" = "$want" ] || { echo "FAIL: api runs $got, expected $1 ($want)" >&2; exit 1; }
  echo "OK: api runs $1 ($want)"
  expect_eq "$(in_server docker compose exec -T api printenv STACK_RELEASE_VERSION)" "$1" "running release reported to Stack"
}
expect_eq() { [ "$1" = "$2" ] || { echo "FAIL: $3: got '$1', want '$2'" >&2; exit 1; }; echo "OK: $3 = $2"; }
probe() {
  curl -fsS --cacert "$server/.caddy-root.crt" --resolve "app.localhost:$HTTPS_PORT:127.0.0.1" \
    "https://app.localhost:$HTTPS_PORT/api/auth/ok"
  echo
}

step "secrets: throwaway age key, example.env with random values, encrypted with sops"
age-keygen -o "$work/age.key" 2>/dev/null
export SOPS_AGE_KEY_FILE=$work/age.key
plain=$work/rehearsal.env
cp deploy/env/example.env "$plain"
sed -i '/^BACKUP_/d' "$plain" # backups go to the overlay's local stand-in (backup-s3), not AWS
kv() { if grep -q "^$1=" "$plain"; then sed -i "s|^$1=.*|$1=$2|" "$plain"; else echo "$1=$2" >>"$plain"; fi; }
rnd() { head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n'; }
pg=$(rnd)
kv DEPLOY_HOST local
kv DEPLOY_PATH "$server"
kv IMAGE_REPO "$REPO"
kv COMPOSE_PROJECT_NAME "$PROJECT"
kv COMPOSE_PROFILES db,s3
kv STACK_MODES core:install,postgres:install,s3:install,smtp:skip
kv S3_BUCKET attachments
kv FLAGS_ON console-update
kv COMPOSE_FILE compose.yaml:compose.backup.yaml
kv PUSHGATEWAY_PORT "$PUSHGATEWAY_PORT"
kv APP_DOMAIN app.localhost
kv CADDY_TLS internal
kv PUBLISH_IP 127.0.0.1
kv HTTP_PORT "$HTTP_PORT"
kv HTTPS_PORT "$HTTPS_PORT"
kv BETTER_AUTH_URL "https://app.localhost:$HTTPS_PORT"
kv POSTGRES_PASSWORD "$pg"
kv TEMPORAL_DB_PASSWORD "$pg"
kv MIGRATION_DATABASE_URL "postgres://postgres:$pg@postgres:5432/app"
kv DATABASE_URL "postgres://app_user:$(rnd)@postgres:5432/app"
kv BETTER_AUTH_SECRET "$(rnd)$(rnd)"
kv WEBHOOK_ENCRYPTION_KEYS "k1:$(rnd)"
kv S3_ENDPOINT http://s3:8333
s3_key=$(rnd) s3_secret=$(rnd)
kv S3_ACCESS_KEY_ID "$s3_key"
kv S3_SECRET_ACCESS_KEY "$s3_secret"
kv BACKUP_APP_S3_ACCESS_KEY_ID "$s3_key"
kv BACKUP_APP_S3_SECRET_ACCESS_KEY "$s3_secret"
kv BACKUP_ENCRYPTION_PASSPHRASE "$(rnd)"
# --config /dev/null: the repo .sops.yaml rules are for deploy/env/, not this temp file
sops --config /dev/null encrypt --age "$(age-keygen -y "$SOPS_AGE_KEY_FILE")" --input-type dotenv \
  --output-type dotenv "$plain" >"$work/rehearsal.enc.env"
rm -f "$plain"
export DEPLOY_ENV_FILE=$work/rehearsal.enc.env
grep -c 'ENC\[' "$DEPLOY_ENV_FILE" | sed 's/^/encrypted values: /'

step "images: v1 from this checkout; v2 adds an expand migration; v3 a failing one"
docker build -q -f apps/api/Dockerfile --build-arg GIT_SHA=v1 -t "$REPO/api:v1" . >/dev/null
docker build -q -f services/worker-py/Dockerfile --build-arg GIT_SHA=v1 -t "$REPO/worker:v1" . >/dev/null
docker build -q -f apps/web/Dockerfile --build-arg VITE_RELEASE=v1 -t "$REPO/web:v1" . >/dev/null
ctx=$work/ctx
mkdir -p "$ctx"
journal=packages/db/migrations/meta/_journal.json
base=$(jq '.entries | length' "$journal") # migrations in this checkout (v1)
add_migration() ( # <from image> <to tag> <tag of migration> <sql>
  umask 077
  local now
  now=$(date +%s%3N)
  printf '%s\n' "$4" >"$ctx/$3.sql"
  docker run --rm --entrypoint cat "$1" "/app/$journal" |
    jq --arg t "$3" --argjson w "$now" \
      '.entries += [{idx: (.entries | length), version: "7", when: $w, tag: $t, breakpoints: true}]' \
      >"$ctx/_journal.json"
  printf 'FROM %s\nCOPY --chmod=0644 %s.sql /app/packages/db/migrations/\nCOPY --chmod=0644 _journal.json /app/%s\n' \
    "$1" "$3" "$journal" >"$ctx/Dockerfile"
  docker build -q -t "$2" "$ctx" >/dev/null
)
add_migration "$REPO/api:v1" "$REPO/api:v2" 0002_rehearsal_expand \
  'ALTER TABLE "projects" ADD COLUMN "rehearsal_note" text;'
add_migration "$REPO/api:v2" "$REPO/api:v3" 0003_rehearsal_broken \
  'ALTER TABLE "projects" ADD COLUMN "broken" no_such_type;'
for v in v2 v3; do
  for n in worker web; do
    printf 'FROM %s\nLABEL rehearsal=%s\n' "$REPO/$n:v1" "$v" | docker build -q -t "$REPO/$n:$v" - >/dev/null
  done
done
for v in v1 v2 v3; do echo "$v api $(digest_of "api:$v")"; done

step "deploy v1"
node scripts/deploy.mjs rehearsal --version v1
expect_api v1
expect_eq "$(sql 'select count(*) from drizzle.__drizzle_migrations')" "$base" "applied migrations"

step "upgrade to v2 (migrate runs before api/worker start)"
node scripts/deploy.mjs rehearsal --version v2
expect_api v2
expect_eq "$(sql 'select count(*) from drizzle.__drizzle_migrations')" $((base + 1)) "applied migrations"
expect_eq "$(sql "select count(*) from information_schema.columns where column_name = 'rehearsal_note'")" 1 \
  "expand column present"
diffs() { in_server docker compose exec -T backup pgbackrest info --output=json | jq '[.[0].backup[] | select(.type == "diff")] | length'; }
expect_eq "$(diffs)" 1 "pre-migration diff backups"

step "rollback to v1 (old code on the expanded schema)"
node scripts/deploy.mjs rehearsal --rollback
expect_api v1
in_server docker compose exec -T caddy sh -ec 'test -r /etc/caddy/sites/s3.caddy'
expect_eq "$(sql 'select count(*) from drizzle.__drizzle_migrations')" $((base + 1)) "applied migrations"

step "deploy v3 without a running backup sidecar: stopped before anything changes"
in_server docker compose stop backup
if node scripts/deploy.mjs rehearsal --version v3; then echo "FAIL: v3 deployed without a backup" >&2; exit 1; fi
expect_eq "$(sed -n 's/^RELEASE_VERSION=//p' "$server/release.env")" v1 "current release"

step "deploy v3 --skip-backup with a failing migration: stopped before anything restarts, v1 keeps serving"
if node scripts/deploy.mjs rehearsal --version v3 --skip-backup; then echo "FAIL: v3 deployed" >&2; exit 1; fi
grep -q 'backup skipped (--skip-backup) v3' "$server/deploy.log" || { echo "FAIL: skip not logged" >&2; exit 1; }
echo "OK: --skip-backup logged in deploy.log"
expect_api v1
expect_eq "$(sql 'select count(*) from drizzle.__drizzle_migrations')" $((base + 1)) "applied migrations"
expect_eq "$(sed -n 's/^RELEASE_VERSION=//p' "$server/release.env")" v1 "current release"
probe
node scripts/deploy.mjs rehearsal --status

step "security headers through Caddy"
curl -fsS -o /dev/null -D - --cacert "$server/.caddy-root.crt" \
  --resolve "app.localhost:$HTTPS_PORT:127.0.0.1" "https://app.localhost:$HTTPS_PORT/" |
  grep -i -E '^(HTTP/|strict-transport|content-security|x-content-type|referrer-policy|server|alt-svc)'
origin=https://app.localhost
if [ "$HTTPS_PORT" != 443 ]; then origin+=":$HTTPS_PORT"; fi
uri='/api/auth/ok?check=redirect'
redirect=$(curl -fsS -o /dev/null -w '%{http_code} %header{location}' \
  --resolve "app.localhost:$HTTP_PORT:127.0.0.1" "http://app.localhost:$HTTP_PORT$uri")
expect_eq "$redirect" "308 $origin$uri" "HTTP redirect"
echo
step "console updates against isolated release tags and an on-runner registry"
# The refusal test above deliberately stopped the sidecar. Require it for every update.
in_server docker compose up -d --wait --no-deps backup
docker run -d -p 127.0.0.1:28501:5000 registry:2 > "$work/registry"
git init -q --bare "$work/upstream"
publish_fixture() {
  local name tag=$1 base=$2
  git --git-dir="$work/upstream" fetch -q --depth=1 "$PWD" "HEAD:refs/tags/$tag"
  for name in api web worker; do
    if [ "$tag" = v1.2.0 ] && [ "$name" = web ]; then
      # Keep the container alive without a listener. The real Compose health check must fail.
      printf 'FROM %s\nCMD ["sleep", "600"]\n' "$REPO/web:$base" | docker build -q -t "$REPO/web:$tag" - >/dev/null
    else
      docker tag "$REPO/$name:$base" "$REPO/$name:$tag"
    fi
    docker push -q "$REPO/$name:$tag" >/dev/null
  done
}
publish_fixture v1.0.0 v1
pin() { docker image inspect --format '{{index .RepoDigests 0}}' "$REPO/$1:v1.0.0"; }
IMAGE_API=$(pin api) IMAGE_WEB=$(pin web) IMAGE_WORKER=$(pin worker) node scripts/deploy.mjs rehearsal --version v1.0.0
# API integration tests exercise operator sign-in and the audited POST. Seed its output here.
sql "insert into \"user\" (id,name,email) values ('fixture','Fixture','operator@example.com')"
cat > "$work/tick.mjs" <<TICK
import { update } from '$PWD/scripts/console-update.mjs';
process.chdir('$server');
await update({registry:'$REPO',repository:'$work/upstream'});
TICK
tick() { node "$work/tick.mjs"; }
approve() {
  tick
  sql "select report->>'reason', report->'missing' from stack_update"
  expect_eq "$(sql "select report->'offer'->>'version' from stack_update")" "$1" "host offer"
  sql "update stack_update set phase='waiting',approved_by='fixture',approved_at=now(),result=null"
}
result() {
  sql "select phase, result->>'reason', result->'missing' from stack_update"
  expect_eq "$(sql "select result->>'status' from stack_update where phase is null")" "$1" "terminal status"
  expect_eq "$(in_server docker compose exec -T api printenv STACK_RELEASE_VERSION)" v1.1.0 "verified release"
  expect_eq "$(sql "select name from \"user\" where id='fixture'")" Fixture "pre-update data"
  probe
}
publish_fixture v1.1.0 v2
approve v1.1.0
tick
result done
publish_fixture v1.2.0 v2
step "refuse an update while the installed S3 check is failing"
approve v1.2.0
before=$(diffs)
cp "$server/release.env" "$work/installed.env"
in_server docker compose stop s3
tick
result failed
expect_eq "$(sql "select result->>'reason', result->'components' from stack_update")" 'components|["s3"]' "failed preflight"
expect_eq "$(diffs)" "$before" "no backup before a healthy preflight"
cmp "$work/installed.env" "$server/release.env"
test ! -f "$server/release.pending"
in_server docker compose up -d --wait --no-deps s3
step "roll back an unhealthy release"
approve v1.2.0
tick
result rolled-back

step "kill the host updater during the health probe and restart it"
publish_fixture v1.3.0 v2
approve v1.3.0
mkdir "$work/interrupt"
cat > "$work/interrupt/curl" <<'PROBE'
#!/bin/sh
touch .probe-started
sleep 120
PROBE
chmod +x "$work/interrupt/curl"
PATH="$work/interrupt:$PATH" setsid node "$work/tick.mjs" &
pid=$!
until [ -f "$server/.probe-started" ]; do kill -0 "$pid"; sleep 1; done
kill -KILL -- "-$pid"
wait "$pid" || true
before=$(diffs)
tick
result rolled-back
tick
expect_eq "$(diffs)" "$before" "interrupted approval was not repeated"
echo "REHEARSAL PASSED"
