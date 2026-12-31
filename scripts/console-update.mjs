// Host only. Pin the source of every executable input in the root-installed file.
// The API returns an approval to compare, never a command, address or file path.
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { componentChecks } from './component-checks.mjs';
import { latestRelease, newestRelease, registryDigest } from './registry.mjs';

const version = /^v(?:0|[1-9]\d{0,14})(?:\.(?:0|[1-9]\d{0,14})){2}$/;

export const mayDeploy = (current, next) =>
  version.test(current) && version.test(next) && newestRelease([current, next]) === next;

function installationReason(current, registry) {
  if (current.busy) return 'busy';
  if (!current.verified || !/^[a-f0-9]{64}$/.test(current.stack)) return 'unverified';
  if (!current.backups) return 'backups';
  if (!version.test(current.version) || current.registry !== registry) return 'unofficial';
  return null;
}

export function eligibility(current, registry, official, next) {
  const reason = installationReason(current, registry);
  if (reason) return reason;
  if (!isDeepStrictEqual(current.images, official)) return 'unofficial';
  if (!isDeepStrictEqual(current.running, current.images)) return 'unverified';
  if (!version.test(next)) return 'lookup';
  return next === current.version || !mayDeploy(current.version, next) ? 'current' : null;
}

export const matchesApproval = (approved, resolved) => isDeepStrictEqual(approved, resolved);

export function missingSettings(env, catalog, compose) {
  const keys = new Set();
  const modes = Object.fromEntries((env.STACK_MODES ?? '').split(',').map((p) => p.split(':')));
  for (const component of catalog) {
    const mode =
      modes[component.id] ?? (component.modes?.length === 1 ? component.modes[0] : 'skip');
    if (mode === 'install' || (component.id === 'backups' && mode === 'connect')) {
      for (const [k, v] of Object.entries(component.install?.env ?? {}))
        if (v && !(v === '{S3_ENDPOINT}' && !env.S3_ENDPOINT)) keys.add(k);
    }
    if (mode === 'connect') {
      for (const field of component.connect ?? []) {
        if (
          !field.answerOnly &&
          field.default === undefined &&
          !field.key.startsWith('@') &&
          !(field.validate && new RegExp(field.validate).test(''))
        )
          keys.add(field.key);
      }
    }
  }
  for (const [, key] of compose.matchAll(/\$\{([A-Z][A-Z0-9_]*):?\?/g)) keys.add(key);
  return [...keys].filter((k) => !env[k]).sort();
}

const read = (file) => readFileSync(file, 'utf8');
const parse = (file) =>
  Object.fromEntries(
    read(file)
      .split('\n')
      .flatMap((line) => {
        const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line);
        return match ? [[match[1], match[2]]] : [];
      }),
  );
const run = (bin, args, input) =>
  execFileSync(bin, args, {
    encoding: 'utf8',
    input,
    stdio: ['pipe', 'pipe', 'pipe'],
    timeout: 120_000,
  }).trim();
const docker = (...args) => run('docker', args);
const exchange = (message) =>
  JSON.parse(
    run(
      'docker',
      ['compose', 'exec', '-T', 'api', 'node', 'apps/api/src/stack-update.ts'],
      JSON.stringify(message),
    ),
  );
const journal = '.console-journal';
function save(state) {
  writeFileSync(`${journal}.next`, JSON.stringify(state), { mode: 0o600 });
  renameSync(`${journal}.next`, journal);
  run('sync', ['-f', '.']);
}
const gitDir = () => join(process.cwd(), '.console-upstream.git');
const git = (...args) => run('git', ['--git-dir', gitDir(), ...args]);
const file = (commit, path) => git('show', `${commit}:${path}`);
function fetchTag(repository, tag) {
  if (!version.test(tag)) throw new Error('invalid version');
  if (!existsSync(gitDir())) git('init', '--bare');
  git('fetch', '--no-tags', '--depth=1', repository, `refs/tags/${tag}`);
  return git('rev-parse', 'FETCH_HEAD^{commit}');
}

async function resolve({ repository, registry }) {
  const env = parse('secrets.env');
  const release = parse('release.env');
  const from = release.RELEASE_VERSION;
  const stack = env.STACK_CONFIG_REVISION;
  const current = {
    version: from,
    stack,
    registry: env.IMAGE_REPO ?? registry,
    busy: existsSync('release.pending'),
    verified:
      existsSync('release.good.tar') &&
      existsSync('release.good.env') &&
      read('release.good.env') === read('release.env') &&
      read('.env') === read('secrets.env') + read('release.env') &&
      spawnSync('tar', ['-df', 'release.good.tar'], { stdio: 'ignore' }).status === 0,
    backups:
      env.COMPOSE_FILE === 'compose.yaml:compose.backup.yaml' &&
      env.BACKUP_ENCRYPTION_PASSPHRASE &&
      docker('compose', 'ps', '-q', '--status', 'running', 'backup'),
  };
  const problem = installationReason(current, registry);
  if (problem) return { reason: problem };

  const names = ['api', 'worker', 'web'];
  if (env.COMPOSE_PROFILES?.split(',').includes('booking')) names.push('caldiy');
  const images = {};
  const running = {};
  for (const name of names) {
    images[name] = release[`IMAGE_${name.toUpperCase()}`];
    if (!images[name]?.startsWith(`${registry}/${name}@sha256:`)) return { reason: 'unofficial' };
    const id = docker('compose', 'ps', '-q', '--status', 'running', name);
    if (
      id &&
      docker('inspect', '--format', '{{.Image}}', id) ===
        docker('image', 'inspect', '--format', '{{.Id}}', images[name])
    )
      running[name] = images[name];
  }
  const refs = async (tag) =>
    Object.fromEntries(
      await Promise.all(
        names.map(async (name) => [
          name,
          await registryDigest(`${registry}/${name}`, tag, { anonymous: true }),
        ]),
      ),
    );
  const next = await latestRelease(registry, { anonymous: true });
  const reason = eligibility({ ...current, images, running }, registry, await refs(from), next);
  if (reason) return { reason };

  const previous = fetchTag(repository, from);
  const commit = fetchTag(repository, next);
  const pins = await refs(next);
  const catalog = JSON.parse(file(commit, 'config/components.json')).components;
  const missing = missingSettings(
    {
      ...env,
      ...Object.fromEntries(names.map((name) => [`IMAGE_${name.toUpperCase()}`, pins[name]])),
    },
    catalog,
    `${file(commit, 'compose.prod.yaml')}\n${file(commit, 'compose.backup.yaml')}`,
  );
  if (missing.length) return { reason: 'missing', missing };
  // Automatic rollback requires the previous binaries to work on the migrated schema.
  const migrations = git(
    'diff',
    '--name-only',
    previous,
    commit,
    '--',
    'packages/db/migrations/*.sql',
  );
  for (const path of migrations.split('\n').filter(Boolean))
    if (/^\s*--\s*contract:/im.test(file(commit, path))) return { reason: 'contract' };
  const manifest = createHash('sha256').update(read('release.env')).digest('hex');
  const target = {
    from,
    version: next,
    stack,
    manifest,
    commit,
    images: Object.fromEntries(names.map((name) => [name, pins[name].split('@')[1]])),
  };
  return { target, previous, pins };
}

function failingComponents(commit) {
  const failed = [];
  const modes = Object.fromEntries(
    parse('secrets.env')
      .STACK_MODES.split(',')
      .map((p) => p.split(':')),
  );
  const catalog = JSON.parse(file(commit, 'config/components.json')).components;
  for (const [id, cmd] of componentChecks(catalog, (c) => modes[c.id] ?? 'skip')) {
    if (id === 'smtp') continue; // Same as infra verify without --mail.
    const input = id === 'tawk' ? file(commit, 'apps/api/src/tawk-selfcheck.ts') : undefined;
    const { status } = spawnSync('sh', ['-c', cmd], {
      input,
      stdio: ['pipe', 'ignore', 'ignore'],
      timeout: 120_000,
    });
    if (status !== 0 && status !== 3) failed.push(id);
  }
  return failed;
}

function deploy(lock, args, release = {}) {
  const env = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    DEPLOY_HOST: 'local',
    DEPLOY_PATH: process.cwd(),
    GIT_DIR: gitDir(),
    ORGFOLD_HOST_COMMIT: release.target?.commit,
  };
  for (const [name, ref] of Object.entries(release.pins ?? {}))
    env[`IMAGE_${name.toUpperCase()}`] = ref;
  const script = fileURLToPath(new URL('./deploy.mjs', import.meta.url));
  return spawnSync(process.execPath, [script, 'console', '--host-update', ...args], {
    env,
    stdio: ['ignore', 'ignore', 'ignore', lock],
  }).status;
}

function finish(state, status, reason) {
  const result = {
    version: state.version,
    status,
    reason,
    missing: state.missing,
    components: state.components,
  };
  save({ ...state, result });
  exchange({ action: 'finish', id: state.id, result });
  unlinkSync(journal);
}

function recover(lock, state, reason = 'interrupted') {
  if (state.result) return finish(state, state.result.status, state.result.reason);
  const pending = existsSync('release.pending');
  if (!pending && !state.restoring) {
    const active = parse('release.env').RELEASE_VERSION;
    if (active === state.version && read('release.env') === read('release.good.env'))
      return finish(state, 'done', null);
    return finish(state, 'failed', reason);
  }
  save({ ...state, restoring: true });
  let restored = false;
  try {
    // Rollback probes the restored app before clearing pending. Repeating it could swap releases.
    restored =
      (!pending || deploy(lock, ['--rollback']) === 0) &&
      parse('release.env').RELEASE_VERSION === state.from &&
      read('release.env') === read('release.good.env');
  } catch {
    /* Leave the recovery files for the operator. */
  }
  if (!restored) writeFileSync('release.pending', 'rollback failed\n');
  return restored ? finish(state, 'rolled-back', reason) : finish(state, 'failed', 'rollback');
}

async function tick(config, lock) {
  if (existsSync(journal)) return recover(lock, JSON.parse(read(journal)));
  const poll = exchange({ action: 'poll' });
  if (poll.disabled) return;
  const id = poll.offer?.id;
  if (
    poll.phase &&
    (typeof id !== 'string' ||
      typeof poll.offer.version !== 'string' ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
      !version.test(poll.offer.version))
  )
    throw new Error('invalid approval');
  if (poll.phase && poll.phase !== 'waiting') {
    // The host committed the claim but stopped before writing its first journal.
    return finish({ id, version: poll.offer.version }, 'failed', 'interrupted');
  }
  if (!poll.phase && poll.offer && Date.now() - Date.parse(poll.reportedAt) < 90_000) return;
  const resolved = await resolve(config).catch(() => ({ reason: 'lookup' }));
  if (!poll.phase) {
    const same =
      poll.offer && matchesApproval(poll.offer, { ...resolved.target, id: poll.offer.id });
    const offer = resolved.target
      ? { ...resolved.target, id: same ? poll.offer.id : randomUUID() }
      : null;
    return exchange({
      action: 'publish',
      report: { offer, reason: resolved.reason ?? null, missing: resolved.missing ?? [] },
    });
  }
  const { target, previous } = resolved;
  if (!target || !matchesApproval(poll.offer, { ...target, id }))
    return finish(
      { id, version: poll.offer.version },
      'failed',
      resolved.reason === 'lookup' ? 'lookup' : 'changed',
    );

  const state = { id, from: target.from, version: target.version };
  const components = failingComponents(previous);
  if (components.length) return finish({ ...state, components }, 'failed', 'components');
  exchange({ action: 'progress', id, phase: 'backing-up' });
  save(state);
  const code = deploy(
    lock,
    [
      '--version',
      target.version,
      '--pending',
      id,
      '--expect-stack-version',
      target.stack,
      '--component-setup',
    ],
    resolved,
  );
  if (code === 7) {
    const missing = read('.console-missing')
      .split('\n')
      .filter((k) => /^[A-Z][A-Z0-9_]*$/.test(k));
    unlinkSync('.console-missing');
    return finish({ ...state, missing }, 'failed', missing.length ? 'missing' : 'checks');
  }
  if (code !== 0) return recover(lock, state, code === 4 ? 'backup' : 'activation');
  try {
    exchange({ action: 'progress', id, phase: 'checking' });
    if (!failingComponents(target.commit).length && deploy(lock, ['--accept', id]) === 0)
      return finish(state, 'done', null);
  } catch {
    /* Verification includes a working updater exchange. */
  }
  return recover(lock, state, 'checks');
}

export async function update(config) {
  const lock = openSync('.deploy.lock', 'a');
  try {
    if (
      spawnSync('flock', ['-n', '3'], { stdio: ['ignore', 'ignore', 'ignore', lock] }).status !== 0
    )
      return;
    writeFileSync('.console-installed', '');
    await tick(config, lock);
  } finally {
    closeSync(lock);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await update(JSON.parse(read(new URL('./upstream.json', import.meta.url))));
  } catch {
    console.error(
      'Console updater could not complete its check. Inspect the host recovery journal.',
    );
    process.exitCode = 1;
  }
}
