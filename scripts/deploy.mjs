#!/usr/bin/env node
// pnpm run deploy -- <env> --version <tag>   deploy a release (images pinned by digest)
// pnpm run deploy -- <env> --rollback        back to the previous release's digests
// pnpm run deploy -- <env> --status          what runs there now
// --skip-backup: deploy without the pre-migration backup (logged on the target; docs/deploy.md 6)
//
// Decrypts deploy/env/<env>.enc.env with sops in memory (key: SOPS_AGE_KEY_FILE or SOPS_AGE_KEY),
// then runs docker compose on DEPLOY_HOST over SSH (DEPLOY_SSH_CONFIG: an ssh config file to use),
// or on this machine with DEPLOY_HOST=local. Image digests come from the registry's HTTP API, so
// this machine needs no Docker (REGISTRY_AUTH=user:token for a private registry).
// Secrets travel only on the stdin of `ssh ... sh -s`: never in argv, never printed.
// Design and server layout: docs/deploy.md, ADR 0016.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { docmostMail, docmostMailKeys, solidtimeMail, solidtimeMailKeys } from './company-mail.mjs';
import { latestRelease, registryDigest } from './registry.mjs';
import { stackConfigRevision } from './stack-revision.mjs';
import { staffCredentialOwners, staffDeployment } from './staff-deploy.mjs';

process.chdir(fileURLToPath(new URL('..', import.meta.url)));
const USAGE =
  'usage: pnpm run deploy -- <env> (--version <tag> [--source <commit>] | --rollback | --status)';
const die = (msg) => {
  console.error(msg);
  process.exit(1);
};
const args = process.argv.slice(2).filter((a) => a !== '--');
const [envName] = args;
const at = args.indexOf('--version');
const version = at > 0 ? args[at + 1] : undefined;
const source = args.includes('--source') ? (args[args.indexOf('--source') + 1] ?? '') : undefined;
const attempt = (flag) => (args.includes(flag) ? (args[args.indexOf(flag) + 1] ?? '') : undefined);
// The local timer passes its already locked fd and independently resolved inputs.
const hostUpdate = args.includes('--host-update');
const expectedConsole = attempt('--expect-console');
const pending = attempt('--pending');
const accept = attempt('--accept');
const expectedStack = attempt('--expect-stack-version');
const existingRelease = attempt('--reuse-release');
const mode = args.includes('--rollback')
  ? 'rollback'
  : args.includes('--status')
    ? 'status'
    : accept !== undefined
      ? 'accept'
      : 'deploy';
if (!/^[a-z0-9][a-z0-9-]*$/.test(envName ?? '')) die(USAGE);
if (source !== undefined && (mode !== 'deploy' || !/^[0-9a-f]{40}$/.test(source))) die(USAGE);
for (const id of [accept, pending]) {
  if (id !== undefined && !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(id)) die(USAGE);
}
if (pending && mode !== 'deploy') die(USAGE);
if (expectedStack !== undefined && (!pending || !/^[a-f0-9]{64}$/.test(expectedStack))) die(USAGE);
if (
  existingRelease !== undefined &&
  (!expectedStack || !source || !/^[a-f0-9]{64}$/.test(existingRelease))
)
  die(USAGE);
if (mode === 'deploy' && !version && !process.env.IMAGE_API) die(USAGE);

// --- configuration: the decrypted env file (process env wins for the DEPLOY_* target keys) ---
const file = process.env.DEPLOY_ENV_FILE ?? `deploy/env/${envName}.enc.env`;
if (
  hostUpdate &&
  (process.env.DEPLOY_HOST !== 'local' ||
    !process.env.DEPLOY_PATH ||
    args.includes('--skip-backup') ||
    source ||
    existingRelease ||
    (mode === 'deploy' &&
      (!pending ||
        !expectedStack ||
        !/^([a-f0-9]{40})$/.test(process.env.ORGFOLD_HOST_COMMIT ?? ''))))
)
  die(USAGE);
const secrets = hostUpdate
  ? mode === 'rollback'
    ? execFileSync(
        'tar',
        ['-xOf', join(process.env.DEPLOY_PATH, 'release.prev.tar'), 'secrets.env'],
        { encoding: 'utf8' },
      )
    : readFileSync(join(process.env.DEPLOY_PATH, 'secrets.env'), 'utf8')
  : execFileSync('sops', ['decrypt', '--input-type', 'dotenv', '--output-type', 'dotenv', file], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    });
const env = Object.fromEntries(
  secrets.split('\n').flatMap((l) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(l);
    return m ? [[m[1], m[2]]] : [];
  }),
);
const stackRevision = stackConfigRevision(env);
const configWithoutRevision = secrets.replace(/^STACK_CONFIG_REVISION=.*\n?/gm, '');
const revisionSecrets = stackRevision
  ? `${configWithoutRevision}${configWithoutRevision.endsWith('\n') ? '' : '\n'}STACK_CONFIG_REVISION=${stackRevision}\n`
  : secrets;
const cfg = (key, fallback) => {
  const value = process.env[key] ?? env[key] ?? fallback;
  if (value === undefined) die(`${key} is not set in ${file}`);
  return value;
};
const host = cfg('DEPLOY_HOST');
const project = cfg('COMPOSE_PROJECT_NAME');
const dir = cfg('DEPLOY_PATH', `/opt/${project}`);
// --- the release: one digest per app image ---
// Upstream images until a fork has its own `v*` release (docs/setup.md).
const UPSTREAM_REPO = 'ghcr.io/mihailorama/orgfold';

async function digest(name) {
  const pinned = process.env[`IMAGE_${name.toUpperCase()}`];
  if (pinned) {
    if (!/(^|@)sha256:[0-9a-f]{64}$/.test(pinned)) {
      die(`IMAGE_${name.toUpperCase()} must be pinned by digest (repo@sha256:...)`);
    }
    return pinned;
  }
  const repo = `${cfg('IMAGE_REPO', UPSTREAM_REPO).toLowerCase()}/${name}`;
  // Remote targets pull from the registry, so its digest is the truth. DEPLOY_HOST=local
  // (rehearsals, air-gapped hosts after `docker load`) pins the image already in the daemon by
  // its image ID (sha256 of its config, as immutable as a digest): `repo@sha256` of a locally
  // built or loaded image does not resolve on every Docker setup, the ID does.
  if (host === 'local') {
    return execFileSync(
      'docker',
      ['image', 'inspect', '--format', '{{.Id}}', `${repo}:${version}`],
      {
        encoding: 'utf8',
      },
    ).trim();
  }
  return registryDigest(repo, version).catch((err) => die(err.message));
}

// --- the scripts that run on the target (POSIX sh, reads .env via docker compose) ---
const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;
const put = (name, content) =>
  `printf %s ${q(Buffer.from(content).toString('base64'))} | base64 -d > ${q(name)}`;
const installerCommit =
  mode === 'deploy'
    ? (hostUpdate && process.env.ORGFOLD_HOST_COMMIT) ||
      source ||
      execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim()
    : undefined;
const releaseFile = (path) =>
  installerCommit
    ? execFileSync('git', ['show', `${installerCommit}:${path}`])
    : readFileSync(path);
const releaseFiles = (dir) =>
  installerCommit
    ? execFileSync('git', ['ls-tree', '--name-only', '-z', `${installerCommit}:${dir}`], {
        encoding: 'utf8',
      })
        .split('\0')
        .filter(Boolean)
    : [];
const paperclipFiles = ['paperclip-agent.mjs', 'paperclip-s3.py'];
const deployFiles = releaseFiles('deploy');
const FILES = {
  'compose.yaml': 'compose.prod.yaml',
  Caddyfile: 'deploy/Caddyfile',
  'temporal-setup.sh': 'infra/temporal/setup-postgres.sh',
  'temporal-dynamicconfig.yaml': 'infra/temporal/dynamicconfig.yaml',
  'db-init.sh': 'deploy/db-init.sh',
  ...Object.fromEntries(
    paperclipFiles
      .filter((file) => deployFiles.includes(file))
      .map((file) => [file, `deploy/${file}`]),
  ),
  // Backup overlay and its image's build context, used when the env file sets
  // COMPOSE_FILE=compose.yaml:compose.backup.yaml (docs/backups.md, docs/deploy.md section 6).
  'compose.backup.yaml': 'compose.backup.yaml',
  'infra/backup/Dockerfile': 'infra/backup/Dockerfile',
  'infra/backup/s3.json': 'infra/backup/s3.json',
  ...Object.fromEntries(
    releaseFiles('infra/backup/bin').map((f) => [`infra/backup/bin/${f}`, `infra/backup/bin/${f}`]),
  ),
};
const head = `set -eu
# The installed .env selects its overlays, even if the shell exports a value.
unset COMPOSE_FILE DOCMOST_COMPANY_MAIL
mkdir -p ${q(dir)}
cd ${q(dir)}
`;
const locked = `trap 'exit 2' EXIT
${head}umask 077
${hostUpdate ? 'exec 9>&3' : 'exec 9>.deploy.lock'}
flock -n -E 5 9 || {
  status=$?
  if [ "$status" -eq 5 ]; then
    echo "another operation is changing this installation" >&2
    trap - EXIT
    exit 5
  fi
  exit 2
}
trap - EXIT
${
  hostUpdate
    ? ''
    : `if [ -f .console-journal ] && ! grep -qx "rollback failed" release.pending 2>/dev/null; then echo "Console update recovery in progress" >&2; exit 5; fi
if [ -f .console-installed ] && [ ! -f release.pending ]; then
  response=$(printf '%s' '{"action":"deploy"}' | docker compose exec -T api node apps/api/src/stack-update.ts 2>/dev/null || true)
  if [ "$response" = '{"busy":true}' ]; then echo "Console update already approved" >&2; exit 5; fi
fi`
}
`;
// ORGFOLD-98: keep a private snapshot of the manifest and matching runtime configuration.
// Preserve the live file and directory inodes for Compose bind mounts.
const snapshots = `save_config() (
  umask 077
  archive=$1
  set -- compose.yaml Caddyfile temporal-setup.sh temporal-dynamicconfig.yaml db-init.sh sites
  for f in compose.backup.yaml infra/backup infra/otel infra/grafana ${paperclipFiles.join(' ')}; do
    if [ -e "$f" ]; then set -- "$@" "$f"; fi
  done
  tar --exclude='*.next' -cf "$archive.next" secrets.env release.env "$@"
  mv "$archive.next" "$archive"
)
restore_config() (
  umask 077
  from=$(mktemp -d .restore.XXXXXXXX)
  trap 'rm -rf "$from"' EXIT
  tar -xpf "$1" -C "$from"
  for f in secrets.env release.env compose.yaml Caddyfile temporal-setup.sh temporal-dynamicconfig.yaml db-init.sh; do
    cat "$from/$f" > "$f"
  done
  for f in ${paperclipFiles.join(' ')}; do
    if [ -f "$from/$f" ]; then
      cat "$from/$f" > "$f"
    else
      rm -f "$f"
    fi
  done
  mkdir -p sites infra/backup
  find sites -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  if [ -f "$from/compose.backup.yaml" ]; then
    cat "$from/compose.backup.yaml" > compose.backup.yaml
    # Overwrite surviving files in place. Backup S3 binds its individual s3.json file.
    find infra/backup -depth -mindepth 1 -print | while IFS= read -r f; do
      if [ ! -e "$from/$f" ]; then rm -rf -- "$f"; fi
    done
    cp -R "$from/infra/backup/." infra/backup/
  else
    rm -f compose.backup.yaml
    find infra/backup -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +
  fi
  for dir in infra/otel infra/grafana; do
    if [ -d "$from/$dir" ]; then
      mkdir -p "$dir"
      find "$dir" -depth -mindepth 1 -print | while IFS= read -r f; do
        if [ ! -e "$from/$f" ]; then rm -rf -- "$f"; fi
      done
      cp -pR "$from/$dir/." "$dir/"
    elif [ -d "$dir" ]; then
      find "$dir" -depth -mindepth 1 -exec rm -rf -- {} +
    fi
  done
  cp -R "$from/sites/." sites/
  # ORGFOLD-163: these templates contain no secrets and Caddy no longer bypasses file modes.
  chmod 644 Caddyfile temporal-setup.sh temporal-dynamicconfig.yaml db-init.sh
  chmod 755 sites
  for f in sites/*.caddy; do [ ! -f "$f" ] || chmod 644 "$f"; done
  if [ -f sites/umami.ready ]; then chmod 644 sites/umami.ready; fi
  cat secrets.env release.env > .env
)
`;
// ORGFOLD-142: remember credential ownership across deactivation and release rollback.
const legacyStaffOwners = `import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
try {
  const env = Object.fromEntries(readFileSync(0, 'utf8').split('\\n').flatMap((line) => {
    const at = line.indexOf('=');
    return at > 0 ? [[line.slice(0, at), line.slice(at + 1)]] : [];
  }));
  const owners = (${staffCredentialOwners.toString()})(env, (value) =>
    createHash('sha256').update(value).digest('hex'));
  for (const [key, owner] of owners) console.log(key + '=' + owner);
} catch {
  console.error('cannot read previous staff credential ownership');
  process.exitCode = 1;
}`;
const staffApiContract = `const { STAFF_ACCESS_CONTRACT } = await import('./apps/api/src/staff-sso.ts');
if (STAFF_ACCESS_CONTRACT !== 'membership-v1') process.exitCode = 1;`;
const staffApiProbe = `const response = await fetch('http://127.0.0.1:3000/internal/staff-agents/installer/check',
  { signal: AbortSignal.timeout(5000) });
if (response.headers.get('x-orgfold-staff-access') === 'membership-v1') console.log(response.status);`;
const staffCredentialCheck = `staff_owners() (
  if grep -qx 'STAFF_RUNTIME_OWNERS_VERSION=1' "$1"; then
    sed -n 's/^STAFF_RUNTIME_KEY_//p' "$1"
  elif grep -q '^STAFF_AGENT_SEATS=.' "$1"; then
    sed -n -E '/^STAFF_AGENT_(DOMAIN|SEATS|MODEL_KEY_[A-Z0-9_]+)=/p' "$1" |
      docker compose run --no-deps --pull never --rm -T --entrypoint node api --input-type=module -e ${q(legacyStaffOwners)} ||
      { echo "cannot verify previously installed staff credentials using the installed API image" >&2; exit 2; }
  fi
)
bind_staff_credentials() (
  umask 077
  tmp=$(mktemp -d .staff-credentials.XXXXXXXX)
  trap 'rm -rf "$tmp"' EXIT
  : > "$tmp/owners"
  if [ -f staff-credential-bindings ]; then cat staff-credential-bindings >> "$tmp/owners"; fi
  for snapshot in secrets.env release.good.tar release.prev.tar release.before.tar release.return.tar; do
    [ "$snapshot" != "$1" ] || continue
    [ -f "$snapshot" ] || continue
    case "$snapshot" in
      *.tar) tar -xOf "$snapshot" secrets.env > "$tmp/previous";;
      *) cp "$snapshot" "$tmp/previous";;
    esac
    staff_owners "$tmp/previous" >> "$tmp/owners"
  done
  staff_owners "$1" > "$tmp/incoming"
  [ -s "$tmp/owners" ] || [ -s "$tmp/incoming" ] || exit 0
  awk -F= '
    FILENAME == ARGV[1] {
      owners[$1] = (($1 in owners) && owners[$1] != $2) ? "retired" : $2
      next
    }
    ($1 in owners) && owners[$1] != $2 { exit 1 }
    { owners[$1] = $2 }
    END { for (key in owners) print key "=" owners[key] }
  ' "$tmp/owners" "$tmp/incoming" > "$tmp/bindings" || { echo "staff credential was previously assigned to a different membership or purpose" >&2; exit 2; }
  mv "$tmp/bindings" staff-credential-bindings
)
check_staff_rollback() (
  umask 077
  tmp=$(mktemp -d .staff-rollback.XXXXXXXX)
  trap 'rm -rf "$tmp"' EXIT
  tar -xOf "$1" secrets.env > "$tmp/previous"
  if ! grep -q '^STAFF_AGENT_SEATS=.' "$tmp/previous"; then exit 0; fi
  if ! grep -qx 'STAFF_RUNTIME_OWNERS_VERSION=1' "$tmp/previous"; then
    echo "rollback cannot verify legacy staff access; deploy the recovery release with the current assignments" >&2
    exit 1
  fi
  effective() {
    sed -n -E '/^(STAFF_AGENT_[A-Z0-9_]+|STAFF_RUNTIME_(COOKIE_|DASHBOARD_)[A-Z0-9_]+|SSO_STAFF_AGENT_GATE_[A-Z0-9_]+|FLAGS_(ON|OFF)|POSTHOG_(HOST|KEY|SECRET_KEY)|BETTER_AUTH_(SECRET|URL)|APP_DOMAIN|HTTPS_PORT|CADDY_TLS)=/p' "$1" | LC_ALL=C sort
  }
  effective "$tmp/previous" > "$tmp/previous-staff"
  effective secrets.env > "$tmp/current-staff"
  cmp -s "$tmp/previous-staff" "$tmp/current-staff" ||
    { echo "rollback would restore different staff access; deploy the recovery release with the current assignments" >&2; exit 1; }
)
check_staff_api() (
  if ! grep -q '^STAFF_AGENT_SEATS=.' secrets.env; then exit 0; fi
  reply=$(docker compose exec -T api node --input-type=module -e ${q(staffApiProbe)} </dev/null 2>/dev/null || true)
  case "$reply" in
    401) exit 0;;
    404)
      if ! grep -Eq '^(STAFF_RUNTIME_NETWORKS|SSO_STAFF_AGENT_GATE_REDIRECT_URIS)=.' secrets.env; then exit 0; fi;;
  esac
  echo "application release does not enforce current staff membership" >&2
  exit 1
)
`;
// Check the activated address, including after restoring an older domain or TLS configuration.
const up = `configured() { sed -n "s/^$1=//p" secrets.env; }
domain=$(configured APP_DOMAIN)
port=$(configured HTTPS_PORT); port=\${port:-443}
ip=$(configured PUBLISH_IP)
case "$ip" in ''|0.0.0.0) ip=127.0.0.1;; esac
url="https://$domain:$port/api/auth/ok"
if [ "$(configured CADDY_TLS)" = internal ]; then set -- --cacert .caddy-root.crt; else set --; fi
docker compose up -d --wait --wait-timeout 600 --remove-orphans </dev/null
case ",$(configured COMPOSE_PROFILES)," in
  *,observability,*)
    # Older releases restored on rollback have no Alertmanager.
    monitoring="otel-collector prometheus grafana"
    if [ -f infra/otel/alertmanager.sh ]; then monitoring="$monitoring alertmanager"; fi
    docker compose up -d --no-deps --force-recreate --wait --wait-timeout 600 $monitoring </dev/null;;
esac
check_staff_api
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile </dev/null >/dev/null 2>&1 ||
  { echo "caddy reload failed: check the Caddyfile (docker compose logs caddy)" >&2; exit 1; }
i=0
until curl -fs -o /dev/null --max-time 5 --resolve "$domain:$port:$ip" "$@" "$url"; do
  if [ "$#" -gt 0 ]; then
    if docker compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt </dev/null > .caddy-root.crt.next 2>/dev/null &&
      [ -s .caddy-root.crt.next ]; then
      cat .caddy-root.crt.next > .caddy-root.crt
      chmod 644 .caddy-root.crt
    fi
    rm -f .caddy-root.crt.next
  fi
  i=$((i + 1)); [ "$i" -lt 45 ] || { echo "health check failed: $url" >&2; exit 1; }; sleep 2
done
for net in $(configured STAFF_RUNTIME_NETWORKS); do
  i=0
  until docker compose exec -T caddy wget -q -O /dev/null -T 3 "http://$net-gate:4180/ping" </dev/null; do
    i=$((i + 1)); [ "$i" -lt 30 ] || { echo "staff gate health check failed: $net" >&2; exit 1; }
    sleep 2
  done
done
echo "healthy: $url"
docker compose ps --format 'table {{.Service}}\\t{{.Image}}\\t{{.Status}}' </dev/null
`;
const promote = `save_config release.good.tar
cp release.env release.good.env.next
mv release.good.env.next release.good.env`;
// Change only installer-managed credentials whose declared value changed. Console logins
// can contain refreshed credentials, so an ordinary re-deploy leaves their files alone.
const loginFiles = `save_login_baseline() (
  umask 077
  if [ -f release.before-login.env ]; then
    chmod 600 release.before-login.env
  else
    tmp=$(mktemp .login-baseline.XXXXXXXX)
    trap 'rm -f "$tmp"' EXIT
    { if [ -f secrets.env ]; then cat secrets.env; fi; } > "$tmp"
    mv "$tmp" release.before-login.env
  fi
)
apply_logins() (
  set -eu
  old=$1
  operation=$2
  value() { [ ! -f "$2" ] || sed -n "s/^$1=//p" "$2"; }
  image=$(value IMAGE_LLM_CLI secrets.env)
  [ -n "$image" ] || exit 0
  directory() {
    path=$(value LLM_CLI_SECRETS_DIR "$1")
    case "$path" in
      '') printf '%s\\n' "$PWD/llm-cli-secrets";;
      /*) printf '%s\\n' "$path";;
      *) printf '%s\\n' "$PWD/$path";;
    esac
  }
  digest() { printf '%s' "$1" | sha256sum | cut -d ' ' -f 1; }
  previous_location=$(realpath -m "$(directory "$old")")
  location=$(realpath -m "$(directory secrets.env)")
  if [ ! -d "$location" ]; then
    mkdir -p "$location"
    if ! docker run --rm --user 0 --entrypoint sh -v "$location:/s" "$image" -c 'chown node:node /s' </dev/null; then
      rmdir "$location"
      exit 1
    fi
  fi
  receipt_dir=".installer-logins/$(digest "$location")"
  mkdir -p "$receipt_dir"
  present() {
    if [ -x "$location" ]; then test -s "$location/$1"
    else
      docker run --rm --user 0 --entrypoint sh -v "$location:/s:ro" "$image" -c 'test -s "/s/$1"' sh "$1" </dev/null
    fi
  }
  empty=$(digest '')
  stopped=0
  for pair in LLM_CLI_CLAUDE_TOKEN:claude-1.token LLM_CLI_CODEX_AUTH:codex-1.auth.json; do
    key=\${pair%%:*}
    name=\${pair#*:}
    previous=$(value "$key" "$old")
    next=$(value "$key" secrets.env)
    receipt="$receipt_dir/$name"
    pending="$receipt.pending"
    expected=$(digest "$next")
    baseline="$empty"
    if [ "$previous_location" = "$location" ]; then baseline=$(digest "$previous"); fi
    last=$(if [ -f "$receipt" ]; then cat "$receipt"; else printf '%s' "$empty"; fi)
    if [ ! -f "$pending" ] && [ "$last" = "$expected" ] &&
      { [ -f "$receipt" ] || [ "$previous_location" != "$location" ] || [ -z "$previous" ]; }; then
      continue
    fi
    if [ ! -f "$receipt" ] && [ ! -f "$pending" ] && [ "$previous_location" = "$location" ] &&
      [ "$previous" = "$next" ] && present "$name"; then
      # Adopt a credential installed before receipts existed, including a refreshed login.
      :
    else
      case ",$(value COMPOSE_PROFILES secrets.env)," in
        *,llm-cli,*)
          if [ "$stopped" -eq 0 ]; then
            # It holds the prior login in memory and can write that login back on completion.
            docker compose stop llm-cli </dev/null
            stopped=1
          fi;;
      esac
      # Keep the intent until the file and its receipt both agree.
      if [ "$baseline" != "$expected" ] && [ ! -f "$pending" ] &&
        { [ "$last" = "$baseline" ] || [ ! -f "$receipt" ]; }; then
        docker run --rm --user 0 --entrypoint sh -v "$location:/s:ro" -v "$PWD/$receipt_dir:/r" "$image" -c '
          set -eu
          umask 077
          tmp=$(mktemp -d /r/.console.XXXXXXXX)
          cleanup() { rm -rf "$tmp"; }
          trap cleanup EXIT
          if [ -f "/s/$1" ]; then cp -p "/s/$1" "$tmp/login"; fi
          rm -rf "/r/$2"
          mv "$tmp" "/r/$2"
        ' sh "$name" "$name.$baseline" </dev/null
      fi
      : > "$pending"
      if [ -z "$next" ] ||
        { [ -d "$receipt.$expected" ] &&
          { [ "$operation" = rollback ] || [ "$expected" = "$baseline" ]; }; }; then
        docker run --rm --user 0 --entrypoint sh -v "$location:/s" -v "$PWD/$receipt_dir:/r:ro" "$image" -c '
          set -eu
          if [ -f "/r/$2/login" ]; then
            cp -p "/r/$2/login" "/s/.$1.next"
            mv "/s/.$1.next" "/s/$1"
          else
            rm -f "/s/$1"
          fi
        ' sh "$name" "$name.$expected" </dev/null
      else
        [ "$key" != LLM_CLI_CODEX_AUTH ] || printf '%s' "$next" | base64 -d >/dev/null
        {
          if [ "$key" = LLM_CLI_CODEX_AUTH ]; then printf '%s' "$next" | base64 -d
          else printf '%s' "$next"; fi
        } | docker run --rm -i --user 0 --entrypoint sh -v "$location:/s" "$image" -c '
          set -eu
          umask 077
          tmp="/s/.$1.next"
          cat > "$tmp"
          chown node:node /s "$tmp"
          mv "$tmp" "/s/$1"
        ' sh "$name"
      fi
    fi
    printf '%s\\n' "$expected" > "$receipt.next"
    mv "$receipt.next" "$receipt"
    rm -f "$pending"
  done
)
`;
const log = (action) =>
  `printf '%s %s %s\\n' "$(date -u +%FT%TZ)" ${q(action)} "$(tr '\\n' ' ' < release.env)" >> deploy.log\n`;

const sshConfig = process.env.DEPLOY_SSH_CONFIG ? ['-F', process.env.DEPLOY_SSH_CONFIG] : [];
// ORGFOLD-134: transfer committed source over the existing deploy connection. The build
// uses the project's Dockerfiles without copying the operator's working tree or credentials.
function buildSource(commit) {
  const scratch = mkdtempSync(join(tmpdir(), 'orgfold-source-'));
  try {
    const archive = join(scratch, 'source.tar');
    execFileSync('git', ['-c', 'tar.umask=0022', 'archive', '--format=tar', '-o', archive, commit]);
    const input = openSync(archive, 'r');
    try {
      const dockerfiles = {
        api: 'apps/api/Dockerfile',
        worker: 'services/worker-py/Dockerfile',
        web: 'apps/web/Dockerfile',
      };
      const webConfig = 'config/web-build-args.txt';
      const inRelease = releaseFiles('config').includes('web-build-args.txt');
      // Commits predating this file still build using the installer's public allowlist.
      const publicWebKeys = (inRelease ? releaseFile(webConfig) : readFileSync(webConfig))
        .toString('utf8')
        .trim()
        .split('\n');
      const webArgs = publicWebKeys
        .flatMap((key) => {
          if (!/^VITE_[A-Z0-9_]+$/.test(key)) throw new Error('invalid public web build argument');
          const value = cfg(key, '');
          return value ? [`--build-arg ${q(`${key}=${value}`)}`] : [];
        })
        .join(' ');
      const builds = Object.entries(dockerfiles).map(([name, dockerfile]) => {
        const args =
          name === 'web'
            ? `--build-arg VITE_RELEASE=${q(commit)} --build-arg VITE_SENTRY_RELEASE=${q(commit)} ${webArgs}`
            : `--build-arg GIT_SHA=${q(commit)}`;
        // ORGFOLD-134: keep the same image for a setup retry with the same build inputs.
        const buildId = createHash('sha256')
          .update(JSON.stringify([dir, args]))
          .digest('hex');
        // Keep images made before source modes were preserved out of the cache.
        const tag = q(`orgfold-source:v2-${commit}-${buildId}-${name}`);
        const inspect = `docker image inspect --format '{{.Id}}' ${tag}`;
        return `if ! id=$(${inspect} 2>/dev/null); then
  docker build ${args} -f ${q(dockerfile)} -t ${tag} . </dev/null >&2
  id=$(${inspect})
fi
printf '%s\\n' "$id"`;
      });
      const script = `${head}umask 077
exec 9>.source-build.lock
flock 9
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
# Preserve the Git archive's modes so non-root users can read files copied into images.
tar -xpf - -C "$scratch"
cd "$scratch"
${builds.join('\n')}`;
      const local = host === 'local';
      const result = execFileSync(
        local ? 'sh' : 'ssh',
        local ? ['-c', script] : [...sshConfig, '-o', 'BatchMode=yes', host, script],
        { encoding: 'utf8', stdio: [input, 'pipe', 'inherit'] },
      )
        .trim()
        .split('\n');
      if (result.length !== 3 || result.some((id) => !/^sha256:[0-9a-f]{64}$/.test(id))) {
        throw new Error('expected three immutable image IDs from the build server');
      }
      const [api, worker, web] = result;
      return { api, worker, web };
    } finally {
      closeSync(input);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function run(script, { status = false } = {}) {
  const sh =
    host === 'local'
      ? ['sh', ['-s']]
      : ['ssh', [...sshConfig, '-o', 'BatchMode=yes', host, 'sh -s']];
  const code = spawnSync(...sh, {
    input: script,
    stdio: hostUpdate ? ['pipe', 'ignore', 'ignore', 3] : ['pipe', 'inherit', 'inherit'],
  }).status;
  return status ? code : code === 0;
}

if (mode === 'status') {
  process.exit(run(`${head}docker compose ps; cat release.env; tail -n 5 deploy.log`) ? 0 : 1);
}
if (mode === 'accept') {
  process.exit(
    run(`${locked}${snapshots}${staffCredentialCheck}
[ -f release.pending ] && [ "$(cat release.pending)" = ${q(accept)} ] || {
  echo "deployment changed before verification completed" >&2; exit 1;
}
bind_staff_credentials secrets.env
check_staff_api
${promote}
rm release.pending
`)
      ? 0
      : 1,
  );
}

if (mode === 'rollback') {
  console.log(`rolling back ${envName} on ${host}`);
  const ok = run(`${locked}${snapshots}${loginFiles}${staffCredentialCheck}
[ -f release.prev.tar ] || { echo "no complete previous release in ${dir}" >&2; exit 1; }
check_staff_rollback release.prev.tar
bind_staff_credentials /dev/null
# Only a verified active configuration may become the return target after rollback.
rm -f release.return.tar
if [ ! -f release.pending ] && [ -f release.good.tar ] && tar -df release.good.tar >/dev/null 2>&1; then
  cp release.good.tar release.return.tar
fi
printf 'rollback\\n' > release.pending
save_login_baseline
restore_config release.prev.tar
apply_logins release.before-login.env rollback
cat release.env
${up}${promote}
if [ -f release.return.tar ]; then
  mv release.return.tar release.prev.tar
  tar -xOf release.prev.tar release.env > release.prev.env
fi
rm release.pending release.before-login.env
${log('rollback')}`);
  process.exit(ok ? 0 : 1);
}

const profiles = cfg('COMPOSE_PROFILES', '').split(',');
const installsPaperclip = profiles.includes('paperclip');
if (
  cfg('COMPOSE_FILE', '')
    .split(':')
    .some((file) => file.split('/').at(-1) === 'compose.permissive.yaml')
) {
  if (installsPaperclip)
    die(
      'Paperclip install is unavailable in the permissive stack. Select Connect (docs/app-builders.md).',
    );
  if (profiles.some((profile) => ['t3code', 'paseo', 'bb', 'orca'].includes(profile)))
    die('Coding-agent consoles bundle proprietary CLIs. Skip them in the permissive stack.');
}
const s3Endpoint = env.S3_ENDPOINT?.replace(/\/+$/, '') ?? '';
const paperclipStorage =
  installsPaperclip && deployFiles.includes('paperclip-s3.py')
    ? {
        PAPERCLIP_S3_ENDPOINT:
          s3Endpoint === 'http://s3:8333' || (profiles.includes('s3') && !s3Endpoint)
            ? 'http://caddy:8333'
            : s3Endpoint || `https://s3.${env.S3_REGION || 'us-east-1'}.amazonaws.com`,
      }
    : {};
let companyMail;
try {
  companyMail = { ...solidtimeMail(env), ...docmostMail(env) };
} catch (err) {
  die(`company mail profile has invalid ${err.message}`);
}
let staff;
let staffKeys;
try {
  if (
    env.STAFF_AGENT_SEATS &&
    env.SSO_STAFF_AGENT_GATE_REDIRECT_URIS &&
    !env.SSO_STAFF_AGENT_GATE_SECRET
  ) {
    throw new Error('set SSO_STAFF_AGENT_GATE_SECRET for the configured staff callbacks');
  }
  staff = staffDeployment(
    env,
    env.STAFF_AGENT_DOMAIN ? releaseFile('compose.prod.yaml').toString('utf8') : '',
  );
  staffKeys = staffCredentialOwners(env, (value) =>
    createHash('sha256').update(value).digest('hex'),
  );
} catch (err) {
  die(`staff workspace configuration: ${err.message}`);
}
const runtime = Object.assign(
  {},
  // Compose reads this dotenv file before interpolating the service's environment.
  Object.fromEntries(
    Object.entries({ ...companyMail, ...paperclipStorage }).map(([key, value]) => [
      key,
      JSON.stringify(value.replaceAll('$', () => '$$')),
    ]),
  ),
  staff?.secrets,
  env.STAFF_AGENT_SEATS ? { STAFF_RUNTIME_OWNERS_VERSION: '1' } : {},
  Object.fromEntries(staffKeys.map(([hash, owner]) => [`STAFF_RUNTIME_KEY_${hash}`, owner])),
);
const replacedMailKeys = new Set([
  ...solidtimeMailKeys,
  ...docmostMailKeys,
  ...Object.keys(companyMail),
  ...Object.keys(paperclipStorage),
]);
const withoutOldMail = revisionSecrets
  .split('\n')
  .filter((line) => !replacedMailKeys.has(line.split('=', 1)[0]))
  .join('\n');
const baseSecrets = staff
  ? withoutOldMail.replace(/^SSO_STAFF_AGENT_GATE_REDIRECT_URIS=.*\n?/gm, '')
  : withoutOldMail;
const targetSecrets = hostUpdate
  ? secrets
  : Object.keys(runtime).length
    ? `${baseSecrets.trimEnd()}\n${Object.entries(runtime)
        .map(([k, v]) => `${k}=${v}`)
        .join('\n')}\n`
    : baseSecrets;
let images;
try {
  images = existingRelease
    ? {}
    : source
      ? buildSource(source)
      : {
          api: await digest('api'),
          worker: await digest('worker'),
          web: await digest('web'),
        };
} catch (err) {
  die(`image preparation failed before deployment: ${err.message}`);
}
// Profile booking (Cal.diy, compose.prod.yaml): its image comes from the same release.
if (profiles.includes('booking')) {
  const anonymous = { anonymous: true };
  images.caldiy =
    source && !process.env.IMAGE_CALDIY
      ? await registryDigest(
          `${UPSTREAM_REPO}/caldiy`,
          await latestRelease(UPSTREAM_REPO, anonymous),
          anonymous,
        )
      : await digest('caldiy');
}
// Caddy sites of the enabled on-box profiles (deploy/sites/<profile>.caddy).
// Read monitoring config from the pinned release, including its dashboard set.
const monitoringDirs = [
  'infra/otel',
  'infra/grafana/dashboards',
  'infra/grafana/provisioning/dashboards',
];
if (profiles.includes('observability')) {
  for (const dir of monitoringDirs) {
    for (const name of releaseFiles(dir)) {
      const file = `${dir}/${name}`;
      FILES[file] = file;
    }
  }
  FILES['infra/grafana/datasources.prod.yaml'] = 'infra/grafana/datasources.prod.yaml';
}
const availableSites = releaseFiles('deploy/sites');
const deployComponents = JSON.parse(releaseFile('config/components.json')).components;
const modes = new Set((env.STACK_MODES ?? '').split(','));
const proxyProfiles = deployComponents
  .filter((c) => c.connectProxy && modes.has(`${c.id}:connect`))
  .map((c) => c.install.profile);
const sites = [...new Set([...profiles, ...proxyProfiles])].filter(
  (p) =>
    (p !== 'ops' || Boolean(env.OPS_PUBLIC_URL && profiles.includes('gate'))) &&
    availableSites.includes(`${p}.caddy`),
);
const componentSetup = args.includes('--component-setup')
  ? deployComponents
      .filter((c) => c.install?.after && profiles.includes(c.install.profile))
      .map((c) => `(\n${releaseFile(c.install.after)}\n)\n`)
      .join('')
  : '';
const release = `${Object.entries(images)
  .map(([k, v]) => `IMAGE_${k.toUpperCase()}=${v}`)
  .join('\n')}\nRELEASE_VERSION=${version ?? 'pinned'}\n${hostUpdate ? 'CONSOLE_RELEASE=1\n' : ''}`;
console.log(
  `deploying ${version ?? 'pinned images'} to ${envName} on ${host}\n${existingRelease ? 'Keeping the installed application images.' : release}`,
);

// Phase 1: stage the new files as *.next and pull the images. Nothing running changes, so a
// failure here needs no rollback.
const staged = `${locked}${snapshots}${loginFiles}${staffCredentialCheck}
${
  expectedConsole !== undefined
    ? `if grep -qx CONSOLE_RELEASE=1 release.env 2>/dev/null; then
  [ "$(sed -n 's/^RELEASE_VERSION=//p' release.env)" = ${q(expectedConsole)} ] || exit 6
fi`
    : ''
}
${
  hostUpdate
    ? `test ! -f release.pending && cmp -s release.env release.good.env && test -s release.good.tar || exit 6
grep -qx 'COMPOSE_FILE=compose.yaml:compose.backup.yaml' secrets.env || exit 6`
    : ''
}
${
  expectedStack
    ? `[ "$(sed -n 's/^STACK_CONFIG_REVISION=//p' secrets.env)" = ${q(expectedStack)} ] || exit 6`
    : ''
}
${
  existingRelease
    ? `[ ! -f release.pending ] && [ "$(sha256sum < release.env | cut -d ' ' -f 1)" = ${q(existingRelease)} ] || exit 6`
    : ''
}
trap 'exit 2' EXIT
umask 022
mkdir -p infra/backup/bin ${profiles.includes('observability') ? monitoringDirs.map(q).join(' ') : ''}
${Object.entries(FILES)
  .map(([to, from]) =>
    put(`${to}.next`, to === 'compose.yaml' && staff ? staff.compose : releaseFile(from)),
  )
  .join('\n')}
rm -rf sites.next && mkdir -p sites sites.next
${sites.map((p) => put(`sites.next/${p}.caddy`, releaseFile(`deploy/sites/${p}.caddy`))).join('\n')}
${staff ? put('sites.next/staff-workspaces.caddy', staff.site) : ''}
${staff && env.CADDY_TLS === 'internal' ? '[ -s .caddy-root.crt ] || { echo "install the base stack first to obtain its internal TLS certificate" >&2; exit 2; }; chmod 644 .caddy-root.crt' : ''}
${
  existingRelease
    ? `cp release.env release.env.next
${images.caldiy ? `grep -q '^IMAGE_CALDIY=' release.env.next || printf '%s\\n' ${q(`IMAGE_CALDIY=${images.caldiy}`)} >> release.env.next` : ''}`
    : put('release.env.next', `${release}INSTALLER_COMMIT=${installerCommit}\n`)
}
(umask 077; ${put('secrets.env.next', targetSecrets)})
(umask 077; cat secrets.env.next release.env.next > .env.next)
${staff ? 'docker compose -f compose.yaml.next --env-file .env.next config --quiet </dev/null' : ''}
docker compose -f compose.yaml.next --env-file .env.next pull --quiet --policy missing --ignore-buildable </dev/null
${
  hostUpdate
    ? `# Validate in the candidate images before touching the running release or the database.
check_settings() {
  docker compose -f compose.yaml.next --env-file .env.next run --no-deps --pull never --rm -T --entrypoint "$@" </dev/null 2>/dev/null
}
invalid=0
keys=$(check_settings node api apps/api/src/env.ts --check-settings) || invalid=1
worker_keys=$(check_settings python worker -c 'try:
    import worker.settings
except KeyError as error:
    print(error.args[0])
    raise SystemExit(1)') || invalid=1
if [ "$invalid" = 1 ]; then
  (umask 077; printf '%s\\n' "$keys" "$worker_keys" | grep -E '^[A-Z][A-Z0-9_]*$' > .console-missing || true)
  trap - EXIT
  exit 7
fi`
    : ''
}
if grep -q '^STAFF_AGENT_SEATS=.' secrets.env.next; then
  docker compose -f compose.yaml.next --env-file .env.next run --no-deps --pull never --rm -T --entrypoint node api --input-type=module -e ${q(staffApiContract)} </dev/null >/dev/null 2>&1 ||
    { echo "candidate API image does not enforce current staff membership" >&2; exit 2; }
fi
bind_staff_credentials secrets.env.next
rm -f release.before.tar release.before.pending
if [ -f release.env ] && [ -f secrets.env ]; then save_config release.before.tar; fi
if [ -f release.pending ]; then cp release.pending release.before.pending; fi
trap - EXIT
`;
const skipBackup = args.includes('--skip-backup');
const connectBackups =
  !skipBackup &&
  modes.has('backups:connect') &&
  env.COMPOSE_FILE?.split(':').includes('compose.backup.yaml');
const diffBackup = 'docker compose exec -T backup /backup/bin/backup.sh diff </dev/null';
const backup = skipBackup
  ? `printf '%s backup skipped (--skip-backup) %s\\n' "$(date -u +%FT%TZ)" ${q(version ?? 'pinned')} >> deploy.log\n`
  : `start_backup=0
if [ ! -f release.good.env ]; then
  echo "first deploy: no data to back up yet"
${
  connectBackups
    ? `elif [ -r secrets.env ] && ! grep -Eq '^COMPOSE_FILE=(.*:)?compose\\.backup\\.yaml(:|$)' secrets.env; then
  start_backup=1`
    : ''
}
else
  if [ -z "$(docker compose ps -q --status running backup </dev/null)" ]; then
    echo "no running backup sidecar: see docs/deploy.md section 6" >&2
    exit 4
  fi
  ${diffBackup} || exit 4
fi
`;

// Serialize staging, backup and activation on the same target, including direct deploys.
const code = run(
  `${staged}${backup}
${hostUpdate ? `printf '%s' ${q(JSON.stringify({ action: 'progress', id: pending, phase: 'updating' }))} | docker compose exec -T api node apps/api/src/stack-update.ts >/dev/null || exit 6` : ''}
trap 'exit 2' EXIT
if [ -f release.good.tar ]; then
  cp release.good.tar release.prev.tar.next
  mv release.prev.tar.next release.prev.tar
  tar -xOf release.prev.tar release.env > release.prev.env.next
  mv release.prev.env.next release.prev.env
fi
if [ -f release.before-login.env ]; then preserve_login_baseline=1; else preserve_login_baseline=0; fi
save_login_baseline
trap 'if [ "$?" -ne 0 ]; then exit 1; fi' EXIT
printf 'starting\\n' > release.pending
${
  profiles.includes('observability')
    ? `find infra/otel infra/grafana -type f ! -name '*.next' -print | while IFS= read -r f; do
  case "$f" in ${Object.keys(FILES)
    .filter((file) => file.startsWith('infra/otel/') || file.startsWith('infra/grafana/'))
    .map(q)
    .join('|')}) ;; *) rm -f -- "$f";; esac
done`
    : ''
}
for f in ${Object.keys(FILES).join(' ')} release.env; do cat "$f.next" > "$f"; rm "$f.next"; done
rm -f sites/*.caddy; for f in sites.next/*.caddy; do [ ! -e "$f" ] || mv "$f" sites/; done; rmdir sites.next
umask 077
cat secrets.env.next > secrets.env; rm secrets.env.next .env.next
cat secrets.env release.env > .env; chmod 600 secrets.env .env
${
  connectBackups
    ? `# Build the shared Postgres/sidecar image once from the newly activated scripts.
docker compose build backup </dev/null
if [ "$start_backup" = 1 ]; then
  docker compose up -d --wait --wait-timeout 600 pushgateway backup </dev/null
  ${diffBackup}
fi`
    : ''
}
if ! docker compose run --rm -T migrate </dev/null; then
  if [ -f release.before.tar ]; then
    restore_config release.before.tar
    if [ -f release.before.pending ]; then mv release.before.pending release.pending; else rm release.pending; fi
    if [ "$preserve_login_baseline" -eq 0 ]; then rm -f release.before-login.env; fi
  fi
  rm -f release.before.tar
  ${log(`migration failed ${version ?? 'pinned'}`).trim()}
  trap - EXIT
  exit 3
fi
apply_logins release.before-login.env deploy
${up}${componentSetup}${pending ? `printf '%s\\n' ${q(pending)} > release.pending` : `${promote}\nrm release.pending`}
rm -f release.before.tar release.before.pending release.before-login.env
${log(`deploy ${version ?? 'pinned'}`)}`,
  { status: true },
);
if (hostUpdate) process.exit(code ?? 1);
if (code === 2 || code === 4)
  die(
    code === 2
      ? 'staging failed; the running release is unchanged'
      : 'pre-migration backup failed; the running release is unchanged',
  );
if (code === 5 || code === 6) process.exit(code);
if (code === 3) {
  die(
    'migration failed before containers were restarted. Inspect the migration output and\n' +
      'verify the running release can still connect to the database before retrying.',
  );
}
if (code !== 0) {
  die(
    `deploy failed during activation. Some services may run the new release.\n` +
      `Roll back: pnpm run deploy -- ${envName} --rollback`,
  );
}
