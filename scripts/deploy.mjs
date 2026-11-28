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
import { randomUUID } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { latestRelease, registryDigest } from './registry.mjs';

process.chdir(new URL('..', import.meta.url).pathname);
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
const pending = attempt('--pending');
const accept = attempt('--accept');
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
if (mode === 'deploy' && !version && !process.env.IMAGE_API) die(USAGE);

// --- configuration: the decrypted env file (process env wins for the DEPLOY_* target keys) ---
const file = process.env.DEPLOY_ENV_FILE ?? `deploy/env/${envName}.enc.env`;
const secrets = execFileSync(
  'sops',
  ['decrypt', '--input-type', 'dotenv', '--output-type', 'dotenv', file],
  {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'inherit'],
  },
);
const env = Object.fromEntries(
  secrets.split('\n').flatMap((l) => {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(l);
    return m ? [[m[1], m[2]]] : [];
  }),
);
const cfg = (key, fallback) => {
  const value = process.env[key] ?? env[key] ?? fallback;
  if (value === undefined) die(`${key} is not set in ${file}`);
  return value;
};
const host = cfg('DEPLOY_HOST');
const project = cfg('COMPOSE_PROJECT_NAME');
const dir = cfg('DEPLOY_PATH', `/opt/${project}`);
const domain = cfg('APP_DOMAIN');
const internalCa = cfg('CADDY_TLS') === 'internal';
const port = cfg('HTTPS_PORT', '443');
const ip = [undefined, '', '0.0.0.0'].includes(env.PUBLISH_IP) ? '127.0.0.1' : env.PUBLISH_IP;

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
const releaseFile = (path) =>
  source ? execFileSync('git', ['show', `${source}:${path}`]) : readFileSync(path);
const releaseFiles = (dir) =>
  source
    ? execFileSync('git', ['ls-tree', '--name-only', '-z', `${source}:${dir}`], {
        encoding: 'utf8',
      })
        .split('\0')
        .filter(Boolean)
    : readdirSync(dir);
const FILES = {
  'compose.yaml': 'compose.prod.yaml',
  Caddyfile: 'deploy/Caddyfile',
  'temporal-setup.sh': 'infra/temporal/setup-postgres.sh',
  'temporal-dynamicconfig.yaml': 'infra/temporal/dynamicconfig.yaml',
  'db-init.sh': 'deploy/db-init.sh',
  // Backup overlay and its image's build context, used when the env file sets
  // COMPOSE_FILE=compose.yaml:compose.backup.yaml (docs/backups.md, docs/deploy.md section 6).
  'compose.backup.yaml': 'compose.backup.yaml',
  'infra/backup/Dockerfile': 'infra/backup/Dockerfile',
  'infra/backup/s3.json': 'infra/backup/s3.json',
  ...Object.fromEntries(
    releaseFiles('infra/backup/bin').map((f) => [`infra/backup/bin/${f}`, `infra/backup/bin/${f}`]),
  ),
};
const url = `https://${domain}:${port}/api/auth/ok`;
const head = `set -eu
mkdir -p ${q(dir)} && cd ${q(dir)}
`;
// Up, reload Caddy (picks up an edited Caddyfile without dropping connections), then probe the
// public URL through Caddy -> web -> api from the host itself.
const up = `docker compose up -d --wait --wait-timeout 600 --remove-orphans
docker compose exec -T caddy caddy reload --config /etc/caddy/Caddyfile --adapter caddyfile >/dev/null 2>&1 ||
  { echo "caddy reload failed: check the Caddyfile (docker compose logs caddy)" >&2; exit 1; }
i=0
until curl -fs -o /dev/null --max-time 5 --resolve ${q(`${domain}:${port}:${ip}`)} \\
  ${internalCa ? '--cacert .caddy-root.crt' : ''} ${q(url)}; do
  ${internalCa ? 'docker compose exec -T caddy cat /data/caddy/pki/authorities/local/root.crt > .caddy-root.crt 2>/dev/null || true' : ':'}
  i=$((i + 1)); [ "$i" -lt 45 ] || { echo "health check failed: ${url}" >&2; exit 1; }; sleep 2
done
echo "healthy: ${url}"
docker compose ps --format 'table {{.Service}}\\t{{.Image}}\\t{{.Status}}'
`;
const promote = 'cp release.env release.good.env.next && mv release.good.env.next release.good.env';
const log = (action) =>
  `printf '%s %s %s\\n' "$(date -u +%FT%TZ)" ${q(action)} "$(tr '\\n' ' ' < release.env)" >> deploy.log\n`;

const sshConfig = process.env.DEPLOY_SSH_CONFIG ? ['-F', process.env.DEPLOY_SSH_CONFIG] : [];
// ORGFOLD-134: transfer committed source over the existing deploy connection. The build
// uses the project's Dockerfiles without copying the operator's working tree or credentials.
function buildSource(commit) {
  const scratch = mkdtempSync(join(tmpdir(), 'orgfold-source-'));
  try {
    const archive = join(scratch, 'source.tar');
    execFileSync('git', ['archive', '--format=tar', '-o', archive, commit]);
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
      const buildId = randomUUID();
      const builds = Object.entries(dockerfiles).map(([name, dockerfile]) => {
        const tag = q(`orgfold-source:${commit}-${buildId}-${name}`);
        const args =
          name === 'web'
            ? `--build-arg VITE_RELEASE=${q(commit)} --build-arg VITE_SENTRY_RELEASE=${q(commit)} ${webArgs}`
            : `--build-arg GIT_SHA=${q(commit)}`;
        return `docker build ${args} -f ${q(dockerfile)} -t ${tag} . </dev/null >&2
docker image inspect --format '{{.Id}}' ${tag}`;
      });
      const script = `set -eu
scratch=$(mktemp -d)
trap 'rm -rf "$scratch"' EXIT
tar -xf - -C "$scratch"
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
  const code = spawnSync(...sh, { input: script, stdio: ['pipe', 'inherit', 'inherit'] }).status;
  return status ? code : code === 0;
}

if (mode === 'status') {
  process.exit(run(`${head}docker compose ps; cat release.env; tail -n 5 deploy.log`) ? 0 : 1);
}
if (mode === 'accept') {
  process.exit(
    run(`${head}
[ -f release.pending ] && [ "$(cat release.pending)" = ${q(accept)} ] || {
  echo "deployment changed before verification completed" >&2; exit 1;
}
${promote}
rm release.pending
`)
      ? 0
      : 1,
  );
}

if (mode === 'rollback') {
  console.log(`rolling back ${envName} on ${host}`);
  const ok =
    run(`${head}[ -f release.prev.env ] || { echo "no previous release in ${dir}" >&2; exit 1; }
rm -f release.pending
mv release.env release.tmp && mv release.prev.env release.env && mv release.tmp release.prev.env
(umask 077; cat secrets.env release.env > .env)
cat release.env
${up}${promote}
${log('rollback')}`);
  process.exit(ok ? 0 : 1);
}

const profiles = cfg('COMPOSE_PROFILES', '').split(',');
let images;
try {
  images = source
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
const availableSites = releaseFiles('deploy/sites');
const sites = profiles.filter((p) => availableSites.includes(`${p}.caddy`));
const release = `${Object.entries(images)
  .map(([k, v]) => `IMAGE_${k.toUpperCase()}=${v}`)
  .join('\n')}\nRELEASE_VERSION=${version ?? 'pinned'}\n`;
console.log(`deploying ${version ?? 'pinned images'} to ${envName} on ${host}\n${release}`);

// Phase 1: stage the new files as *.next and pull the images. Nothing running changes, so a
// failure here needs no rollback.
const staged = `${head}umask 022
mkdir -p infra/backup/bin
${Object.entries(FILES)
  .map(([to, from]) => put(`${to}.next`, releaseFile(from)))
  .join('\n')}
rm -rf sites.next && mkdir -p sites sites.next
${sites.map((p) => put(`sites.next/${p}.caddy`, releaseFile(`deploy/sites/${p}.caddy`))).join('\n')}
${put('release.env.next', release)}
(umask 077; ${put('secrets.env.next', secrets)})
(umask 077; cat secrets.env.next release.env.next > .env.next)
docker compose -f compose.yaml.next --env-file .env.next pull --quiet --policy missing
`;
if (!run(staged)) die('staging failed; nothing was changed on the target');

// Pre-migration backup: a differential pgBackRest backup (WAL archiving already gives
// point-in-time recovery; this pins a restore point right before the migration), taken by the
// backup sidecar on the target, same as `pnpm run backup:now` locally. No sidecar or a failed
// backup stops the deploy before anything changes. The very first deploy has nothing to back up.
// --skip-backup is the explicit way past it (e.g. a managed database with provider snapshots);
// it is written to deploy.log on the target.
if (args.includes('--skip-backup')) {
  console.warn('WARNING: --skip-backup: deploying WITHOUT a pre-migration backup');
  run(
    `${head}printf '%s backup skipped (--skip-backup) %s\\n' "$(date -u +%FT%TZ)" ${q(version ?? 'pinned')} >> deploy.log`,
  );
} else {
  const backup =
    run(`${head}if [ ! -f release.good.env ]; then echo "first deploy: no data to back up yet"; exit 0; fi
if [ -z "$(docker compose ps -q --status running backup)" ]; then
  echo "no running backup sidecar: set COMPOSE_FILE=compose.yaml:compose.backup.yaml (docs/deploy.md section 6)" >&2
  exit 1
fi
docker compose exec -T backup /backup/bin/backup.sh diff`);
  if (!backup) {
    die(
      'pre-migration backup failed; nothing was changed on the target.\n' +
        `Fix it, or deploy without a backup (logged): pnpm run deploy -- ${envName} --version <tag> --skip-backup`,
    );
  }
}

// Phase 2: swap the files in place (same inode, so the mounted Caddyfile updates) and make the
// last release that passed its health check the rollback target (never a failed one). Then the
// migration runs as a one-off container BEFORE `up`: `up` recreates api/worker/web (removing the
// old containers) before it waits for the migrate service, so a failing migration inside `up`
// would take the running release down. If it fails, the release state goes back (exit 3).
const code = run(
  `${head}rm -f release.pending
[ ! -f release.good.env ] || cp release.good.env release.prev.env
for f in ${Object.keys(FILES).join(' ')} release.env; do cat "$f.next" > "$f"; rm "$f.next"; done
# same directory inode (bind-mounted into caddy), new contents
rm -f sites/*.caddy; for f in sites.next/*.caddy; do [ ! -e "$f" ] || mv "$f" sites/; done; rmdir sites.next
umask 077
cat secrets.env.next > secrets.env; rm secrets.env.next .env.next
cat secrets.env release.env > .env; chmod 600 secrets.env .env
if ! docker compose run --rm -T migrate; then
  [ ! -f release.good.env ] || { cp release.good.env release.env; cat secrets.env release.env > .env; }
  ${log(`migration failed ${version ?? 'pinned'}`).trim()}
  exit 3
fi
${up}${pending ? `printf '%s\\n' ${q(pending)} > release.pending` : promote}
${log(`deploy ${version ?? 'pinned'}`)}`,
  { status: true },
);
if (code === 3) {
  die(
    'migration failed: nothing was restarted and the previous release stays current. The database\n' +
      'is unchanged (drizzle applies pending migrations in one transaction). Fix it, release again.',
  );
}
if (code !== 0) {
  die(
    `deploy failed after the migration. Some services may run the new release.\n` +
      `Roll back: pnpm run deploy -- ${envName} --rollback`,
  );
}
