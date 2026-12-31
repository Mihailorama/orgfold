import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  eligibility,
  matchesApproval,
  mayDeploy,
  missingSettings,
  update,
} from './console-update.mjs';

const registry = 'ghcr.io/mihailorama/orgfold';
const images = Object.fromEntries(
  ['api', 'web', 'worker'].map((name) => [name, `${registry}/${name}@sha256:${'1'.repeat(64)}`]),
);
const current = {
  version: 'v1.9.9',
  registry,
  images,
  running: images,
  verified: true,
  backups: true,
  stack: 'a'.repeat(64),
  busy: false,
};
const target = {
  version: 'v1.10.0',
  images,
  commit: 'f'.repeat(40),
  stack: current.stack,
  from: current.version,
  manifest: 'e'.repeat(64),
};
const check = (changed, next = target.version) =>
  eligibility({ ...current, ...changed }, registry, images, next);
for (const [reason, patch] of [
  ['unofficial', { version: 'main' }],
  ['unofficial', { registry: 'example.org/fork' }],
  ['unofficial', { images: { ...images, api: `sha256:${'0'.repeat(64)}` } }],
  ['unofficial', { images: { ...images, worker: images.worker.replaceAll('1', '2') } }],
  ['unverified', { running: { ...images, web: 'other' } }],
  ['unverified', { verified: false }],
  ['unverified', { stack: '' }],
  ['backups', { backups: false }],
  ['busy', { busy: true }],
])
  test(`refuses ${Object.keys(patch)} (${reason})`, () => assert.equal(check(patch), reason));

test('rechecks every approved field against independently resolved release data', () => {
  assert.equal(check({}), null);
  assert.ok(matchesApproval(target, target));
  for (const change of [
    { version: 'v1.10.1' },
    { commit: 'e'.repeat(40) },
    { manifest: 'a'.repeat(64) },
    { stack: 'b'.repeat(64) },
    { from: 'v1.0.0' },
    { images: { ...images, api: 'evil' } },
    { images: { ...images, caldiy: 'unexpected' } },
    { registry: 'evil' },
  ]) {
    assert.equal(matchesApproval({ ...target, ...change }, target), false);
  }
  for (const version of [
    'v0.9.0',
    'v1.9.9',
    'v1.11.0-rc',
    'v1.11.0\n',
    'v1.11.0;exit',
    'v2.00.0',
    'latest',
  ])
    assert.ok(check({}, version));
});

test('refuses missing target settings by key, including profile and connect fields', () => {
  const catalog = [
    { id: 'one', install: { env: { A: 'required', B: 'ok' } } },
    {
      id: 'two',
      connect: [
        { key: 'C', secret: true },
        { key: 'D', default: '' },
        { key: 'AWS_ENDPOINT', validate: '^(https?://.+)?$' },
      ],
    },
  ];
  assert.deepEqual(
    missingSettings(
      { STACK_MODES: 'one:install,two:connect', B: 'local-dev-example' },
      catalog,
      `\${NEW_KEY:?required} \${OPTIONAL:-}`,
    ),
    ['A', 'C', 'NEW_KEY'],
  );
});

test('stale management checkout cannot undo a console update, even through a non-version pin', () => {
  for (const version of ['v1.9.9', 'main', 'pinned', 'abc123'])
    assert.equal(mayDeploy('v1.10.0', version), false);
  for (const version of ['v1.10.0', 'v2.0.0']) assert.equal(mayDeploy('v1.10.0', version), true);
});

test('host rechecks a pull, backs up once, restores a failed component and recovers a stopped timer', async (t) => {
  const root = process.cwd();
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-pull-'));
  const path = process.env.PATH;
  t.after(() => {
    process.chdir(root);
    process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });
  const write = (name, body) => writeFileSync(join(dir, name), body, { mode: 0o700 });
  const read = (name) => readFileSync(join(dir, name), 'utf8');
  const repository = join(dir, 'fixture.git');
  execFileSync('git', ['init', '-q', '--bare', repository]);
  execFileSync('git', [
    '--git-dir',
    repository,
    'fetch',
    '-q',
    '--depth=1',
    root,
    'HEAD:refs/tags/v1.9.9',
    'HEAD:refs/tags/v1.10.0',
  ]);
  write(
    'docker',
    `#!/bin/sh
set -eu
case "$*" in
  'compose ps -q '*) echo running;;
  'inspect '*|'image inspect '*) echo image;;
  'compose exec -T api node apps/api/src/stack-update.ts')
    message=$(cat)
    echo "$message" >> trace
    case "$message" in
      *'"poll"'*) cat poll;;
      *'"publish"'*) echo "$message" > published; echo '{}';;
      *) echo '{}';;
    esac;;
  *'apps/api/src/env.ts --check-settings') if test -f missing; then echo NEW_REQUIRED_KEY; exit 1; fi;;
  'compose exec -T backup '*) echo backup >> trace;;
  'compose run --rm -T migrate') echo migrate >> trace;;
  *readyz*) if test -f broken; then exit 1; fi;;
  *'worker.selfcheck llm'*)
    if test -f broken || test -f outage; then exit 1; fi
    if grep -q '^RELEASE_VERSION=v1.10.0' release.env && test -f bad; then touch outage; exit 1; fi;;
  'compose up '*) if test -f cannot-start; then exit 1; fi;;
esac`,
  );
  write('curl', '#!/bin/sh\nexit 0\n');
  write('sops', '#!/bin/sh\ncat "$DEPLOY_ENV_FILE"\n');
  write(
    'fixture.env',
    `DEPLOY_HOST=local
DEPLOY_PATH=${dir}
COMPOSE_PROJECT_NAME=fixture
APP_DOMAIN=app.example.com
CADDY_TLS=internal
COMPOSE_PROFILES=db
COMPOSE_FILE=compose.yaml:compose.backup.yaml
STACK_MODES=core:install,llm:connect
AI_CONTOUR=fixture
AI_PROJECT_SUMMARY_PROVIDER=fixture
AI_PROJECT_SUMMARY_MODEL=fixture
TEMPORAL_DB_PASSWORD=fixture
BETTER_AUTH_SECRET=local-dev-fixture
WEBHOOK_ENCRYPTION_KEYS=local-dev-fixture
BACKUP_ENCRYPTION_PASSPHRASE=local-dev-fixture
IMAGE_REPO=${registry}
`,
  );
  process.env.PATH = `${dir}:${path}`;
  execFileSync(process.execPath, ['scripts/deploy.mjs', 'fixture', '--version', 'v1.9.9'], {
    env: {
      PATH: process.env.PATH,
      DEPLOY_ENV_FILE: join(dir, 'fixture.env'),
      IMAGE_API: images.api,
      IMAGE_WEB: images.web,
      IMAGE_WORKER: images.worker,
    },
  });
  process.chdir(dir);
  write('trace', '');
  t.mock.method(globalThis, 'fetch', async (url) => {
    assert.ok(url.startsWith('https://ghcr.io/v2/mihailorama/orgfold/'));
    return url.includes('/tags/')
      ? Response.json({ tags: ['v1.10.0'] })
      : new Response(null, {
          headers: {
            'docker-content-digest': `sha256:${(url.endsWith('v1.9.9') ? '1' : '2').repeat(64)}`,
          },
        });
  });
  const tick = () => update({ repository, registry });
  const approve = async () => {
    write('poll', '{}');
    await tick();
    const { report } = JSON.parse(read('published'));
    assert.ok(report.offer, `${report.reason} ${report.missing}`);
    write('poll', JSON.stringify({ phase: 'waiting', offer: report.offer }));
    return report.offer;
  };
  const stale = await approve();
  write('poll', JSON.stringify({ phase: 'waiting', offer: { ...stale, commit: 'b'.repeat(40) } }));
  await tick();
  assert.match(read('trace'), /"reason":"changed"/);
  assert.doesNotMatch(read('trace'), /^backup$/m);
  write('missing', '');
  await approve();
  await tick();
  assert.match(read('trace'), /"missing":\["NEW_REQUIRED_KEY"\]/);
  assert.doesNotMatch(read('trace'), /^backup$/m);
  rmSync('missing');
  write('broken', '');
  const installed = read('release.env');
  await approve();
  await tick();
  assert.match(read('trace'), /"reason":"components".*"components":\["core","llm"\]/);
  assert.doesNotMatch(read('trace'), /^(backup|migrate)$/m);
  assert.equal(read('release.env'), installed);
  rmSync('broken');
  // The provider fails after activation and is still down after a healthy rollback.
  write('bad', '');
  await approve();
  await tick();
  assert.match(read('trace'), /"status":"rolled-back","reason":"checks"/);
  assert.match(read('release.env'), /RELEASE_VERSION=v1.9.9/);
  rmSync('bad');
  rmSync('outage');
  const offer = await approve();
  await tick();
  assert.match(read('trace'), /"status":"done"/);
  assert.match(read('release.env'), /CONSOLE_RELEASE=1/);
  write('release.pending', offer.id);
  write(
    '.console-journal',
    JSON.stringify({
      id: offer.id,
      from: offer.from,
      version: offer.version,
      previous: offer.commit,
    }),
  );
  await tick();
  assert.match(read('trace'), /"status":"rolled-back","reason":"interrupted"/);
  assert.match(read('release.env'), /RELEASE_VERSION=v1.9.9/);
  // Recovery was interrupted after rollback had already restored the snapshot.
  write('.console-journal', JSON.stringify({ ...offer, previous: offer.commit, restoring: true }));
  write('broken', '');
  await tick();
  assert.equal(read('trace').match(/"status":"rolled-back","reason":"interrupted"/g)?.length, 2);
  // Compose itself fails during rollback. Preserve the marker even if files match.
  write('.console-journal', JSON.stringify(offer));
  write('release.pending', offer.id);
  write('cannot-start', '');
  await tick();
  assert.match(read('trace'), /"status":"failed","reason":"rollback"/);
  assert.match(read('release.pending'), /rollback failed/);
  assert.equal(read('trace').match(/^backup$/gm)?.length, 2);
  assert.equal(read('trace').match(/^migrate$/gm)?.length, 2);
});
