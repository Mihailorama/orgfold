import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('ORGFOLD-98: failed acceptance restores the verified images, env, and Caddy inputs together', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orgfold-deploy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = join(root, 'target');
  mkdirSync(target);
  const input = join(root, 'input.env');
  const executable = (name, body) =>
    writeFileSync(join(root, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 });
  executable('sops', 'for arg do input=$arg; done; cat "$input"');
  executable(
    'docker',
    `case "$1 $2" in
  'compose run') test "$DEPLOY_TEST_MIGRATE" != fail;;
  'compose up') test "$DEPLOY_TEST_MIGRATE" != fail-start; cp release.env running.env;;
  'run --rm')
    write=$3
    for arg do
      case "$arg" in *:/s) location=$(printf '%s' "$arg" | sed 's|:/s$||');; esac
    done
    if [ "$write" = -i ]; then
      if [ "$DEPLOY_TEST_MIGRATE" = fail-login ]; then exit 5; fi
      cat > "$location/claude-1.token"
    fi;;
esac`,
  );
  executable('curl', 'echo "$*" >> "$DEPLOY_TEST_CURL"');
  const deploy = (domain, id, args, migrate = 'pass', holdLock = false) => {
    const image = `sha256:${id.repeat(64)}`;
    writeFileSync(
      input,
      `DEPLOY_HOST=local\nDEPLOY_PATH=${target}\nCOMPOSE_PROJECT_NAME=fixture\nAPP_DOMAIN=${domain}\nCADDY_TLS=internal\nCOMPOSE_PROFILES=${domain === 'new.example.test' ? 'crm' : ''}\nIMAGE_LLM_CLI=stub:test\nLLM_CLI_CLAUDE_TOKEN=fixture-${domain}\n`,
    );
    const nodeArgs = ['scripts/deploy.mjs', 'fixture', ...args];
    const command = holdLock
      ? ['flock', [join(target, '.deploy.lock'), process.execPath, ...nodeArgs]]
      : [process.execPath, nodeArgs];
    return spawnSync(command[0], command[1], {
      encoding: 'utf8',
      env: {
        PATH: `${root}:${process.env.PATH}`,
        DEPLOY_ENV_FILE: input,
        DEPLOY_TEST_MIGRATE: migrate,
        DEPLOY_TEST_CURL: join(root, 'curl.log'),
        IMAGE_API: image,
        IMAGE_WORKER: image,
        IMAGE_WEB: image,
      },
    });
  };
  const run = (...args) => {
    const result = deploy(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const read = (name) => readFileSync(join(target, name), 'utf8');
  run('old.example.test', 'a', ['--version', 'v1', '--skip-backup']);
  assert.equal(statSync(join(target, 'release.good.tar')).mode & 0o077, 0);
  const contested = deploy(
    'new.example.test',
    'b',
    ['--version', 'v2', '--skip-backup'],
    'pass',
    true,
  );
  assert.equal(contested.status, 5);
  assert.match(contested.stderr, /another operation is changing this installation/);
  assert.doesNotMatch(contested.stderr, /Roll back/);
  assert.match(read('release.env'), /RELEASE_VERSION=v1/);
  const login = 'llm-cli-secrets/claude-1.token';
  assert.equal(read(login), 'fixture-old.example.test');
  mkdirSync(join(target, 'release.before.tar.next'));
  const staging = deploy('new.example.test', 'b', ['--version', 'v2', '--skip-backup']);
  assert.match(staging.stderr, /staging failed; the running release is unchanged/);
  assert.doesNotMatch(staging.stderr, /Roll back/);
  assert.equal(read('release.env'), read('running.env'));
  rmSync(join(target, 'release.before.tar.next'), { recursive: true });
  const id = 'b8013176-c78b-4094-aa56-c30ac3d274ee';
  const failedStart = deploy(
    'new.example.test',
    'b',
    ['--version', 'v2', '--skip-backup', '--pending', id],
    'fail-start',
  );
  assert.equal(failedStart.status, 1);
  assert.equal(deploy('new.example.test', 'b', ['--accept', id]).status, 1);
  run('new.example.test', 'b', ['--version', 'v2', '--skip-backup', '--pending', id]);
  assert.match(read('release.good.env'), /RELEASE_VERSION=v1/);
  assert.match(read('.env'), /COMPOSE_PROFILES=crm/);
  assert.ok(read('sites/crm.caddy'));
  writeFileSync(join(target, 'sites', 'candidate.ready'), '');
  const retry = deploy(
    'new.example.test',
    'c',
    ['--version', 'v3', '--skip-backup', '--pending', id],
    'fail',
  );
  assert.equal(retry.status, 1);
  assert.match(read('release.env'), /RELEASE_VERSION=v2/);
  assert.equal(read('release.env'), read('running.env'));
  assert.equal(read('release.pending').trim(), id);
  assert.equal(
    deploy('new.example.test', 'b', ['--accept', '99ad32e6-6754-4224-bce8-be21cefb3688']).status,
    1,
  );
  run('new.example.test', 'b', ['--rollback']);
  assert.match(read('.env'), /APP_DOMAIN=old.example.test/);
  assert.match(read('.env'), new RegExp(`IMAGE_API=sha256:${'a'.repeat(64)}`));
  assert.doesNotMatch(read('.env'), /COMPOSE_PROFILES=crm/);
  assert.throws(() => read('sites/crm.caddy'), { code: 'ENOENT' });
  assert.throws(() => read('sites/candidate.ready'), { code: 'ENOENT' });
  assert.equal(read(login), 'fixture-old.example.test');
  assert.match(
    readFileSync(join(root, 'curl.log'), 'utf8').trim().split('\n').at(-1),
    /old\.example\.test/,
  );

  const failure = deploy('new.example.test', 'b', ['--version', 'v3', '--skip-backup'], 'fail');
  assert.equal(failure.status, 1);
  assert.match(failure.stderr, /migration failed/);
  assert.match(read('.env'), /APP_DOMAIN=old.example.test/);
  assert.match(read('release.env'), /RELEASE_VERSION=v1/);

  rmSync(join(target, '.installer-logins'), { recursive: true });
  const failedLogin = deploy(
    'new.example.test',
    'b',
    ['--version', 'v2', '--skip-backup'],
    'fail-login',
  );
  assert.equal(failedLogin.status, 1);
  assert.match(failedLogin.stderr, /Roll back/);
  assert.equal(read(login), 'fixture-old.example.test');
  assert.match(read('secrets.env'), /LLM_CLI_CLAUDE_TOKEN=fixture-new.example.test/);
  run('new.example.test', 'b', ['--version', 'v2', '--skip-backup']);
  assert.equal(read(login), 'fixture-new.example.test');
  writeFileSync(join(target, login), 'refreshed-in-console');
  run('new.example.test', 'b', ['--version', 'v2', '--skip-backup']);
  assert.equal(read(login), 'refreshed-in-console');
});
