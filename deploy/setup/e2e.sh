#!/usr/bin/env bash
# End-to-end test of `pnpm run infra` (docs/setup.md "Tests", ADR 0032). A fresh Ubuntu "server"
# that has only root with a password, cloud-init's sshd drop-in and no Docker
# (deploy/setup/e2e/compose.yaml); the release images, built from this checkout, in a registry;
# Mailpit as the SMTP server to connect. Runs `infra --answers ci.answers.json --yes` (bootstrap,
# env, deploy, after-deploy steps, verify), runs it again (nothing changes, secrets kept), then
# `infra verify`, and checks the hardening from outside. Tears down; KEEP=1 keeps it running.
set -euo pipefail
cd "$(dirname "$0")/../.."
for tool in sops age-keygen docker ssh ssh-keygen curl jq ss; do
  command -v "$tool" >/dev/null || { echo "missing tool: $tool" >&2; exit 1; }
done
export E2E_SSH_PORT=${E2E_SSH_PORT:-54022} E2E_HTTPS_PORT=${E2E_HTTPS_PORT:-54443}
export E2E_REGISTRY_PORT=${E2E_REGISTRY_PORT:-54500} E2E_MAILPIT_PORT=${E2E_MAILPIT_PORT:-54825}
for p in "$E2E_SSH_PORT" "$E2E_HTTPS_PORT" "$E2E_REGISTRY_PORT" "$E2E_MAILPIT_PORT"; do
  [ -z "$(ss -ltnH "sport = :$p")" ] || { echo "port $p is in use: abort" >&2; exit 1; }
done
work=$(mktemp -d "${E2E_TMP:-${TMPDIR:-/tmp}}/infra-e2e.XXXXXX")
answers=deploy/setup/e2e/ci.answers.json
if [ "${INFRA_E2E_SOURCE_BUILD:-0}" = 1 ] || [ "${INFRA_E2E_DEFER_SMTP:-0}" = 1 ]; then
  jq --arg source "${INFRA_E2E_SOURCE_BUILD:-0}" --arg defer "${INFRA_E2E_DEFER_SMTP:-0}" '
    (if $source == "1" then .images.source = "server" else . end)
    | if $defer == "1" then .components.smtp = {"mode": "skip"} | .operators = "owner@example.test" else . end
  ' "$answers" >"$work/answers.json"
  answers="$work/answers.json"
fi
reg=127.0.0.1:$E2E_REGISTRY_PORT/saas-infra
dc() { docker compose -f deploy/setup/e2e/compose.yaml "$@"; }
cleanup() {
  local rc=$?
  [ "$rc" = 0 ] || dc exec -T server sh -c 'cd /opt/saas-infra 2>/dev/null && docker compose ps -a && docker compose logs --tail 30' || true
  [ "${KEEP:-}" = 1 ] && { echo "kept: $work (dc down -v when done)"; return; }
  dc down -v -t 5 >/dev/null 2>&1 || true
  if [ "${INFRA_E2E_SOURCE_BUILD:-0}" != 1 ]; then
    for i in api worker web; do docker image rm -f "$reg/$i:e2e" >/dev/null 2>&1 || true; done
  fi
  rm -rf "$work"
}
trap cleanup EXIT
step() { printf '\n=== %s\n' "$*"; }

step "throwaway keys: ssh (the founder's key) and age"
ssh-keygen -q -t ed25519 -N '' -C infra-e2e -f "$work/id"
age-keygen -o "$work/age.key" 2>/dev/null
cat >"$work/ssh_config" <<CONF
Host infra-e2e
  HostName 127.0.0.1
  Port $E2E_SSH_PORT
  IdentityFile $work/id
  IdentitiesOnly yes
  UserKnownHostsFile $work/known_hosts
  StrictHostKeyChecking accept-new
CONF
export DEPLOY_SSH_CONFIG=$work/ssh_config DEPLOY_ENV_FILE=$work/e2e.enc.env REGISTRY_INSECURE=1
export SOPS_AGE_KEY_FILE=$work/age.key SOPS_AGE_RECIPIENTS=$(age-keygen -y "$work/age.key")
# the one connect secret, from the environment as in CI or a managed offering
export INFRA_SMTP_URL='smtp://10.54.54.11:1025?tls=none'

step "server (root + password, no Docker), registry, Mailpit"
dc up -d --build --wait
for i in $(seq 1 60); do
  dc exec -T server systemctl is-active --quiet ssh.service && break
  sleep 1
done
dc exec -T server systemctl is-active --quiet ssh.service
# what ssh-copy-id does on a real server (it needs the password typed)
dc exec -T server sh -c 'cat >/root/.ssh/authorized_keys && chmod 600 /root/.ssh/authorized_keys' <"$work/id.pub"

if [ "${INFRA_E2E_SOURCE_BUILD:-0}" != 1 ]; then
  step "release images from this checkout -> registry"
  # Use committed file modes just like the source installer. COPY from a private checkout can
  # leave the non-root image user unable to read the application or its migration scripts.
  git -c tar.umask=0022 archive --format=tar HEAD >"$work/source.tar"
  docker build -q -f apps/api/Dockerfile --build-arg GIT_SHA=e2e -t "$reg/api:e2e" - <"$work/source.tar" >/dev/null
  docker build -q -f services/worker-py/Dockerfile --build-arg GIT_SHA=e2e -t "$reg/worker:e2e" - <"$work/source.tar" >/dev/null
  docker build -q -f apps/web/Dockerfile --build-arg VITE_RELEASE=e2e -t "$reg/web:e2e" - <"$work/source.tar" >/dev/null
  docker run --rm --network none --entrypoint sh "$reg/api:e2e" -ec 'test -r packages/db/src/migrate.ts'
  for i in api worker web; do docker push -q "$reg/$i:e2e" >/dev/null; done
fi

step "staff sizing before the deploy user exists"
node scripts/infra.mjs plan --answers "$answers" --yes >"$work/plan.log"
grep -F 'Agent sessions: 10 staff workspaces, 15 simultaneous sessions at peak.' "$work/plan.log"
grep -F 'Separate session host: 23 GiB RAM, 15 vCPU to start.' "$work/plan.log"
grep -E 'Shared host: .*\([0-9]+ vCPU detected\)' "$work/plan.log"
[ ! -e "$DEPLOY_ENV_FILE" ]
dc exec -T server sh -c '! id deploy >/dev/null 2>&1 && test ! -e /opt/saas-infra && ! command -v docker >/dev/null'

step "pnpm run infra -- --answers $answers --yes"
node scripts/infra.mjs --answers "$answers" --yes
if [ "${INFRA_E2E_SOURCE_BUILD:-0}" = 1 ]; then
  release=$(dc exec -T server cat /opt/saas-infra/release.env)
  grep -Fx "RELEASE_VERSION=$(git rev-parse HEAD)" <<<"$release"
  for image in API WORKER WEB; do
    grep -Ex "IMAGE_${image}=sha256:[0-9a-f]{64}" <<<"$release"
  done
fi

step "again: nothing to change, generated secrets kept, the env file not rewritten"
sum=$(sha256sum <"$DEPLOY_ENV_FILE")
node scripts/infra.mjs --answers "$answers" --yes | tee "$work/rerun.log"
grep -q 'env keys: no change' "$work/rerun.log"
[ "$sum" = "$(sha256sum <"$DEPLOY_ENV_FILE")" ] || { echo "FAIL: env file rewritten" >&2; exit 1; }
if [ "${INFRA_E2E_SOURCE_BUILD:-0}" = 1 ]; then
  [ "$release" = "$(dc exec -T server cat /opt/saas-infra/release.env)" ] ||
    { echo "FAIL: source release images changed on retry" >&2; exit 1; }
  echo 'OK: source release manifest unchanged on retry'
fi

step "pnpm run infra -- verify"
if [ "${INFRA_E2E_DEFER_SMTP:-0}" = 1 ]; then
  node scripts/infra.mjs verify --answers "$answers"
else
  node scripts/infra.mjs verify --answers "$answers" --mail
fi

step "hardening, seen from outside"
out=$(ssh -F "$work/ssh_config" -o BatchMode=yes -o PubkeyAuthentication=no root@infra-e2e true 2>&1 || :)
case $out in *"Permission denied (publickey)."*) echo "OK: only key login offered" ;; *) echo "FAIL: $out" >&2; exit 1 ;; esac
dc exec -T server sh -c 'sshd -T | grep -x "passwordauthentication no" && ufw status && id deploy'

step "provider packages need a separate removal answer, never --yes"
dc exec -T server dpkg-query -W -f='${db:Status-Status}' qemu-guest-agent | grep -x installed
if dc exec -T server env STEP=remove-provider-agents sh -s <deploy/setup/bootstrap.sh; then
  echo 'FAIL: provider package removed without approval' >&2; exit 1
fi
dc exec -T server dpkg-query -W -f='${db:Status-Status}' qemu-guest-agent | grep -x installed
dc exec -T server env STEP=remove-provider-agents PROVIDER_AGENTS_APPROVED=qemu-guest-agent sh -s <deploy/setup/bootstrap.sh
if dc exec -T server dpkg-query -W -f='${db:Status-Status}' qemu-guest-agent 2>/dev/null | grep -qx installed; then
  echo 'FAIL: explicitly approved removal did not run' >&2; exit 1
fi

step "each changed container starts with reduced privileges"
dc exec -T server sh -ec 'cd /opt/saas-infra; docker inspect $(docker compose ps -aq)' >"$work/containers.json"
jq -e '
  ["caddy","migrate","api","worker","llm-cli","web","redis","temporal-setup","temporal","temporal-namespace","postgres","s3","vault-db","umami-db","umami","vault"] as $expected
  | [.[] | select(.Config.Labels["com.docker.compose.service"] as $s | $expected | index($s))] as $services
  | ($services | length) == ($expected | length)
    and all($services[]; (.State.Running or (.State.Status == "exited" and .State.ExitCode == 0))
      and (.HostConfig.SecurityOpt | index("no-new-privileges:true") != null)
      and (.HostConfig.CapDrop | index("ALL") != null))
' "$work/containers.json" >/dev/null
dc exec -T server sh -ec 'cd /opt/saas-infra; docker compose exec -T api node -e '\''const s=require("fs").readFileSync("/proc/self/status","utf8");if(!/^NoNewPrivs:\s+1$/m.test(s)||!/^CapBnd:\s+0+$/m.test(s))process.exit(1)'\'''

step "published non-web port: IPv4 and IPv6 probes outside the server"
dc cp deploy/setup/e2e/web-dual-stack.yaml server:/tmp/web-dual-stack.yaml
dc exec -T server sh -ec 'cd /opt/saas-infra; docker compose -f compose.yaml -f /tmp/web-dual-stack.yaml up -d --wait caddy'
dc exec -T server docker run -d --name guard-probe --restart unless-stopped -p 18080:80 caddy:2.11-alpine caddy respond --listen :80 --body guard-probe >/dev/null
wait_probe() {
  for i in $(seq 1 30); do
    dc exec -T server curl -fsS http://127.0.0.1:18080/ >/dev/null 2>&1 && return
    sleep 1
  done
  echo 'FAIL: probe container did not start' >&2; exit 1
}
probe_outside() {
  local expected=$1 address
  for address in 10.54.54.20 '[fd54:54::20]'; do
    if curl --noproxy '*' -g -fsS --connect-timeout 2 --max-time 3 "http://$address:18080/" >"$work/probe.txt" 2>/dev/null; then
      [ "$expected" = allowed ] && grep -qx guard-probe "$work/probe.txt" || { echo "FAIL: blocked port answered on $address" >&2; exit 1; }
    else
      [ "$expected" = blocked ] || { echo "FAIL: positive control unreachable on $address" >&2; exit 1; }
    fi
  done
}
check_guard() {
  for i in $(seq 1 90); do
    dc exec -T server systemctl is-active --quiet docker.service && break
    sleep 1
  done
  dc exec -T server sh -ec 'systemctl is-active --quiet docker.service; iptables -C DOCKER-USER -j ORGFOLD-PUBLIC; ip6tables -C DOCKER-USER -j ORGFOLD-PUBLIC'
  wait_probe
  probe_outside blocked
  ssh -F "$work/ssh_config" -o BatchMode=yes root@infra-e2e true
  for address in 10.54.54.20 '[fd54:54::20]'; do
    curl --noproxy '*' -g -fsS --max-time 10 -H 'Host: localhost' -o /dev/null "http://$address/"
    curl --noproxy '*' -fsSk --retry 30 --retry-connrefused --retry-delay 2 --max-time 10 \
      --resolve "localhost:443:$address" https://localhost/api/auth/ok
  done
}
wait_probe
# Private fixture only: prove that the route and listener work before testing the filter.
dc exec -T server sh -ec 'iptables -D DOCKER-USER -j ORGFOLD-PUBLIC; ip6tables -D DOCKER-USER -j ORGFOLD-PUBLIC'
probe_outside allowed
dc exec -T server /usr/local/sbin/orgfold-docker-public-guard
check_guard
dc exec -T server sh -ec 'iptables -S ORGFOLD-PUBLIC; ip6tables -S ORGFOLD-PUBLIC' >"$work/guard.rules"
dc exec -T server /usr/local/sbin/orgfold-docker-public-guard
dc exec -T server sh -ec 'iptables -S ORGFOLD-PUBLIC; ip6tables -S ORGFOLD-PUBLIC' >"$work/guard.again"
cmp "$work/guard.rules" "$work/guard.again"
dc exec -T server systemctl restart docker.service
check_guard
step "Docker does not start when its pre-start guard fails"
dc exec -T server sh -ec '
  test ! -e /run/orgfold-guard-failure-marker
  cp /usr/local/sbin/orgfold-docker-public-guard /tmp/guard.good
  systemctl stop docker.service docker.socket
  printf "%s\n" "#!/bin/sh" "if [ \"\${1:-}\" = --prepare ]; then" \
    "  printf executed >/run/orgfold-guard-failure-marker" "  exit 1" "fi" "exit 0" >/usr/local/sbin/orgfold-docker-public-guard
  systemctl reset-failed docker.service
  if systemctl start docker.service; then echo "FAIL: Docker started without its guard" >&2; exit 1; fi
  grep -qx executed /run/orgfold-guard-failure-marker
  if systemctl is-active --quiet docker.service; then exit 1; fi
'
probe_outside blocked
dc exec -T server sh -ec '
  systemctl stop docker.service docker.socket
  cat /tmp/guard.good >/usr/local/sbin/orgfold-docker-public-guard
  rm /tmp/guard.good
  systemctl reset-failed docker.service
  systemctl start docker.service
'
check_guard
step "failed bootstrap restores a stopped installation's previous Docker hooks"
dc cp deploy/setup/bootstrap.sh server:/tmp/bootstrap-security.sh
dc exec -T server sh -ec '
  guard=/usr/local/sbin/orgfold-docker-public-guard
  hook=/etc/systemd/system/docker.service.d/10-orgfold-public-guard.conf
  cp -p "$guard" /tmp/guard.before
  cp -p "$hook" /tmp/hook.before
  systemctl stop docker.service docker.socket
  systemctl disable docker.service
  export STEP=base DEPLOY_USER=deploy DEPLOY_PATH=/opt/saas-infra
  DOCKER_PUBLIC_GUARD=$(printf "%s\n" "#!/bin/sh" "if [ \"\${1:-}\" = --prepare ]; then exec sh /tmp/guard.before --prepare; fi" "exit 1")
  export DOCKER_PUBLIC_GUARD
  export DOCKER_PUBLIC_GUARD_DOCKER="$(cat "$hook")"
  if sh /tmp/bootstrap-security.sh; then echo "FAIL: incompatible bootstrap succeeded" >&2; exit 1; fi
  cmp "$guard" /tmp/guard.before
  cmp "$hook" /tmp/hook.before
  sleep 3
  test "$(systemctl show -p ActiveState --value docker.service)" = inactive
  test "$(systemctl show -p ActiveState --value docker.socket)" = inactive
  test "$(systemctl is-enabled docker.service)" = disabled
  systemctl reset-failed docker.service
  systemctl enable docker.service
  systemctl start docker.service
  rm /tmp/guard.before /tmp/hook.before /tmp/bootstrap-security.sh
'
check_guard
step "guard returns after a fresh server boot"
dc restart server
check_guard
echo 'OK: IPv4/IPv6 non-web port blocked, HTTP/HTTPS and SSH reachable, rerun and Docker/server restarts passed'

curl -fsS -k --resolve "localhost:$E2E_HTTPS_PORT:127.0.0.1" "https://localhost:$E2E_HTTPS_PORT/api/auth/ok"
echo
# Umami's site opens only after its default admin login was replaced (sites/umami.ready)
for i in $(seq 1 60); do
  if code=$(curl -s -k --max-time 5 -o /dev/null -w '%{http_code}' --resolve "umami.localhost:$E2E_HTTPS_PORT:127.0.0.1" \
    "https://umami.localhost:$E2E_HTTPS_PORT/api/heartbeat"); then
    [ "$code" = 200 ] && break
  else code=000; fi
  sleep 2
done
[ "$code" = 200 ] || { echo "FAIL: umami site answers $code" >&2; exit 1; }
echo "OK: umami site open after the admin step"
echo
if [ "${INFRA_E2E_DEFER_SMTP:-0}" = 1 ]; then
  step "first admin sign-in without SMTP"
  payload=$(
    dc exec -T server sh -c 'cd /opt/saas-infra && docker compose exec -T api node apps/api/src/bootstrap-owner.ts' |
      node -e 'const u = new URL(require("node:fs").readFileSync(0, "utf8").trim());
        const fragment = new URLSearchParams(u.hash.slice(1));
        if (u.pathname !== "/sign-in" || u.search || !fragment.get("setupToken")) process.exit(1);
        process.stdout.write(JSON.stringify({email: fragment.get("setupEmail"), otp: fragment.get("setupToken")}));'
  )
  sign_in() {
    printf '%s' "$payload" | curl -sk -o /dev/null -w '%{http_code}' --max-time 10 \
      --resolve "localhost:$E2E_HTTPS_PORT:127.0.0.1" -H 'Origin: https://localhost' \
      -H 'Content-Type: application/json' --data-binary @- \
      "https://localhost:$E2E_HTTPS_PORT/api/auth/sign-in/email-otp"
  }
  [ "$(sign_in)" = 200 ]
  [ "$(sign_in)" = 400 ]
  unset payload
  echo "OK: setup link signed in the owner once without SMTP"
else
  curl -fsS "http://127.0.0.1:$E2E_MAILPIT_PORT/api/v1/search?query=subject:Self-check" |
    jq -e '.messages | length > 0' >/dev/null
  echo "OK: the self-check mail arrived"
fi
echo
echo "INFRA E2E PASSED"
