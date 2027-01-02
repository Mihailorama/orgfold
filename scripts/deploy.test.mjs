import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('ORGFOLD-98: failed acceptance restores the verified images, env, and Caddy inputs together', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orgfold-deploy-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  let target = join(root, 'target');
  mkdirSync(target);
  let staffConfig = '';
  let ambientDocmostCompanyMail;
  const input = join(root, 'input.env');
  const executable = (name, body) =>
    writeFileSync(join(root, name), `#!/bin/sh\nset -eu\n${body}\n`, { mode: 0o700 });
  executable('sops', 'for arg do input=$arg; done; cat "$input"');
  executable(
    'docker',
    `services() {
  profiles=,\${COMPOSE_PROFILES-$(sed -n 's/^COMPOSE_PROFILES=//p' .env | tail -1)},
  echo api
  case "$profiles" in *,llmops,*) printf '%s\\n' clickhouse langfuse-worker langfuse-web;; esac
  case "$profiles" in *,llmops,*|*,s3,*) echo shared;; esac
  case "$profiles" in *,crm,*) echo crm-worker;; esac
}
case "$*" in
  'compose config --services') services;;
  'compose ps -q --status running backup') if [ -f running-backup ]; then echo running; fi;;
  'compose build backup') grep -qx 'COMPOSE_FILE=compose.yaml:compose.backup.yaml' .env;;
  'compose up '*pushgateway' backup') echo start >> backup.log; touch running-backup;;
  'compose exec -T backup /backup/bin/backup.sh diff')
    echo diff >> backup.log
    test "$DEPLOY_TEST_MIGRATE" != fail-backup;;
  'compose run --rm -T migrate') echo migrate >> backup.log;;
esac
case "$1 $2" in
  'compose -f') case "$*" in
    *'STAFF_ACCESS_CONTRACT'*) test "$DEPLOY_TEST_MIGRATE" != old-staff-api;;
  esac;;
  'compose run') case "$*" in
    'compose run --no-deps --pull never --rm -T --entrypoint node api --input-type=module -e '*)
      shift 10
      test -f compose.yaml
      input=$(mktemp)
      trap 'rm -f "$input"' EXIT
      cat > "$input"
      if grep -q '^BETTER_AUTH_SECRET=' "$input"; then exit 9; fi
      node "$@" < "$input";;
    *) test "$DEPLOY_TEST_MIGRATE" != fail;;
  esac;;
  'compose stop') case "$*" in
    'compose stop llm-cli') rm -f running-login;;
    *) echo "$*" >> stopped.log;;
  esac;;
  'compose exec') case "$*" in
    *'/internal/staff-agents/'*)
      if grep -q '^SSO_STAFF_AGENT_GATE_REDIRECT_URIS=.' secrets.env; then echo 401; else echo 404; fi;;
  esac;;
  'compose up')
    printf '%s\\n' "$*" >> compose-up.log
    services > started.log
    test -z "\${DOCMOST_COMPANY_MAIL+x}"
    test "$DEPLOY_TEST_MIGRATE" != fail-start
    cp release.env running.env
    if [ ! -f running-login ] && [ -f llm-cli-secrets/claude-1.token ]; then
      cp llm-cli-secrets/claude-1.token running-login
    fi;;
  'run --rm')
    write=$3
    for arg do
      case "$arg" in
        *:/s|*:/s:ro) location=$(printf '%s' "$arg" | sed 's|:/s.*$||');;
        *:/r|*:/r:ro) recovery=$(printf '%s' "$arg" | sed 's|:/r.*$||');;
        claude-1.token|codex-1.auth.json) name="$arg";;
        claude-1.token.*|codex-1.auth.json.*) checkpoint="$arg";;
        *'mktemp -d /r/'*) snapshot=1;;
        *'rm -f'*) remove=1;;
      esac
    done
    if [ "\${snapshot:-}" = 1 ]; then
      rm -rf "$recovery/$checkpoint"
      mkdir "$recovery/$checkpoint"
      if [ -f "$location/$name" ]; then cp -p "$location/$name" "$recovery/$checkpoint/login"; fi
    elif [ "\${remove:-}" = 1 ]; then
      if [ -f "$recovery/$checkpoint/login" ]; then
        cp -p "$recovery/$checkpoint/login" "$location/$name"
      else
        rm -f "$location/$name"
      fi
    elif [ "$write" = -i ]; then
      if [ "$DEPLOY_TEST_MIGRATE" = fail-login ]; then exit 5; fi
      cat > "$location/$name"
      if [ "$DEPLOY_TEST_MIGRATE" = interrupt-login ]; then exit 3; fi
    fi;;
esac`,
  );
  executable('curl', 'echo "$*" >> "$DEPLOY_TEST_CURL"');
  const deploy = (domain, id, args, migrate = 'pass', holdLock = false) => {
    const image = `sha256:${id.repeat(64)}`;
    const login =
      domain === 'console.example.test'
        ? ''
        : `LLM_CLI_CLAUDE_TOKEN=fixture-${domain}\nLLM_CLI_CODEX_AUTH=${Buffer.from(`auth-${domain}`).toString('base64')}\n`;
    writeFileSync(
      input,
      `DEPLOY_HOST=local\nDEPLOY_PATH=${target}\nCOMPOSE_PROJECT_NAME=fixture\nAPP_DOMAIN=${domain}\nCADDY_TLS=internal\nCOMPOSE_PROFILES=llm-cli${domain === 'new.example.test' ? ',crm' : domain === 'monitor.example.test' ? ',ops,observability' : ''}\nIMAGE_LLM_CLI=stub:test\nBETTER_AUTH_SECRET=fixture-key-repeated-in-mock-target\nSTACK_MODES=crm:skip\n${login}${staffConfig}`,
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
        ...(ambientDocmostCompanyMail === undefined
          ? {}
          : { DOCMOST_COMPANY_MAIL: ambientDocmostCompanyMail }),
      },
    });
  };
  const run = (...args) => {
    const result = deploy(...args);
    assert.equal(result.status, 0, result.stderr);
  };
  const read = (name) => readFileSync(join(target, name), 'utf8');
  run('old.example.test', 'a', ['--version', 'v1', '--skip-backup']);
  const stackVersion = /^STACK_CONFIG_REVISION=(.+)$/m.exec(read('secrets.env'))?.[1];
  assert.match(stackVersion, /^[a-f0-9]{64}$/);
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
  const stale = deploy('new.example.test', 'b', [
    '--version',
    'v2',
    '--skip-backup',
    '--pending',
    id,
    '--expect-stack-version',
    stackVersion,
  ]);
  assert.equal(stale.status, 6);
  assert.match(read('release.pending'), /starting/);
  run('new.example.test', 'b', ['--version', 'v2', '--skip-backup', '--pending', id]);
  assert.match(read('release.good.env'), /RELEASE_VERSION=v1/);
  assert.match(read('.env'), /COMPOSE_PROFILES=llm-cli,crm/);
  assert.ok(read('sites/crm.caddy'));
  writeFileSync(join(target, 'sites', 'candidate.ready'), '');
  writeFileSync(join(target, 'sites', 'umami.ready'), '', { mode: 0o644 });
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
  assert.equal(statSync(join(target, 'sites/crm.caddy')).mode & 0o777, 0o644);
  assert.equal(statSync(join(target, 'sites/umami.ready')).mode & 0o777, 0o644);
  assert.equal(statSync(join(target, 'secrets.env')).mode & 0o077, 0);
  assert.equal(
    deploy('new.example.test', 'b', ['--accept', '99ad32e6-6754-4224-bce8-be21cefb3688']).status,
    1,
  );
  run('new.example.test', 'b', ['--rollback']);
  assert.equal(read('stopped.log'), 'compose stop crm-worker\n');
  assert.match(read('.env'), /APP_DOMAIN=old.example.test/);
  assert.match(read('.env'), new RegExp(`IMAGE_API=sha256:${'a'.repeat(64)}`));
  assert.doesNotMatch(read('.env'), /COMPOSE_PROFILES=llm-cli,crm/);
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
  assert.equal(statSync(join(target, 'release.before-login.env')).mode & 0o077, 0);
  assert.match(failedLogin.stderr, /Roll back/);
  assert.equal(read(login), 'fixture-old.example.test');
  assert.match(read('secrets.env'), /LLM_CLI_CLAUDE_TOKEN=fixture-new.example.test/);
  run('new.example.test', 'b', ['--version', 'v2', '--skip-backup']);
  assert.equal(read(login), 'fixture-new.example.test');
  assert.equal(read('running-login'), 'fixture-new.example.test');
  assert.equal(read('llm-cli-secrets/codex-1.auth.json'), 'auth-new.example.test');
  writeFileSync(join(target, login), 'refreshed-in-console');
  run('new.example.test', 'b', ['--version', 'v2', '--skip-backup']);
  assert.equal(read(login), 'refreshed-in-console');

  const interrupted = deploy(
    'old.example.test',
    'a',
    ['--version', 'v3', '--skip-backup'],
    'interrupt-login',
  );
  assert.match(interrupted.stderr, /deploy failed during activation/);
  assert.equal(read(login), 'fixture-old.example.test');
  run('new.example.test', 'b', ['--rollback']);
  assert.equal(read(login), 'refreshed-in-console');
  assert.equal(read('running-login'), 'refreshed-in-console');

  run('console.example.test', 'a', ['--version', 'v4', '--skip-backup']);
  rmSync(join(target, '.installer-logins'), { recursive: true });
  writeFileSync(join(target, login), 'owned-by-console');
  const unmanaged = deploy(
    'new.example.test',
    'b',
    ['--version', 'v5', '--skip-backup'],
    'fail-login',
  );
  assert.match(unmanaged.stderr, /deploy failed during activation/);
  run('console.example.test', 'a', ['--rollback']);
  assert.equal(read(login), 'owned-by-console');
  const imported = deploy(
    'new.example.test',
    'b',
    ['--version', 'v5', '--skip-backup'],
    'interrupt-login',
  );
  assert.match(imported.stderr, /deploy failed during activation/);
  assert.equal(read(login), 'fixture-new.example.test');
  const abandoned = deploy(
    'old.example.test',
    'a',
    ['--version', 'v6', '--skip-backup'],
    'fail-login',
  );
  assert.match(abandoned.stderr, /deploy failed during activation/);
  const cleared = deploy(
    'console.example.test',
    'c',
    ['--version', 'v7', '--skip-backup'],
    'fail-start',
  );
  assert.match(cleared.stderr, /deploy failed during activation/);
  run('console.example.test', 'a', ['--rollback']);
  assert.equal(read(login), 'owned-by-console');
  writeFileSync(join(target, '.caddy-root.crt'), 'fixture-ca', { mode: 0o600 });
  const projectKey = createHash('sha256').update('fixture-project-key').digest('hex');
  const assignments = {
    orgId: 'org',
    seats: { user: { name: 'first', membershipId: 'member' } },
    projectReads: { [projectKey]: { userId: 'user', membershipId: 'member', projectIds: ['p'] } },
  };
  staffConfig = [
    'STAFF_AGENT_DOMAIN=agents.example.test',
    `STAFF_AGENT_SEATS=${JSON.stringify(assignments)}`,
    'SSO_STAFF_AGENT_GATE_SECRET=fixture-long-staff-agent-gate-secret',
    'STAFF_AGENT_MODEL_URL=https://model.example.test/v1',
    'STAFF_AGENT_MODEL=test-model',
    'STAFF_AGENT_MODEL_KEY_FIRST=fixture-first-model-key',
    '',
  ].join('\n');
  const oldApi = deploy(
    'old.example.test',
    'd',
    ['--version', 'v8', '--skip-backup'],
    'old-staff-api',
  );
  assert.match(oldApi.stderr, /candidate API image does not enforce current staff membership/);
  assert.doesNotMatch(read('compose.yaml'), /staff-first-agent:/);
  assert.equal(read('release.env'), read('running.env'));
  run('old.example.test', 'd', ['--version', 'v8', '--skip-backup']);
  assert.match(read('compose.yaml'), /staff-first-agent:/);
  assert.match(read('sites/staff-workspaces.caddy'), /first\.agents\.example\.test/);
  assert.match(read('secrets.env'), /^STAFF_RUNTIME_DASHBOARD_FIRST=[a-f0-9]{64}$/m);
  assert.doesNotMatch(read('compose.yaml'), /fixture-first-model-key/);
  assert.doesNotMatch(read('release.env'), /STAFF_/);
  // Simulate a verified release from before credential ownership was stored.
  const legacy = read('secrets.env').replace(/^STAFF_RUNTIME_(?:KEY_.*|OWNERS_VERSION=.*)\n/gm, '');
  const oldSnapshot = mkdtempSync(join(root, 'old-staff-snapshot-'));
  const good = join(target, 'release.good.tar');
  execFileSync('tar', ['-xf', good, '-C', oldSnapshot]);
  const legacyArchive = (archive, secrets) => {
    writeFileSync(join(oldSnapshot, 'secrets.env'), secrets);
    execFileSync('tar', [
      '-cf',
      archive,
      '-C',
      oldSnapshot,
      'secrets.env',
      'release.env',
      'compose.yaml',
      'Caddyfile',
      'temporal-setup.sh',
      'temporal-dynamicconfig.yaml',
      'db-init.sh',
      'sites',
      'compose.backup.yaml',
      'infra/backup',
    ]);
  };
  legacyArchive(good, legacy);
  legacyArchive(
    join(target, 'release.before.tar'),
    legacy.replace('fixture-first-model-key', 'fixture-before-model-key'),
  );
  rmSync(join(target, 'staff-credential-bindings'));
  writeFileSync(join(target, 'secrets.env'), legacy.replaceAll('member"', 'pending-member"'));
  writeFileSync(join(target, 'release.pending'), id);
  const acceptedWrongOwner = deploy('old.example.test', 'a', ['--accept', id]);
  assert.notEqual(acceptedWrongOwner.status, 0);
  assert.match(acceptedWrongOwner.stderr, /staff credential was previously assigned/);
  assert.equal(read('release.pending'), id);
  writeFileSync(join(target, 'secrets.env'), legacy);
  run('old.example.test', 'a', ['--rollback']);
  assert.doesNotMatch(read('compose.yaml'), /staff-first-agent:/);
  assert.doesNotMatch(read('secrets.env'), /STAFF_RUNTIME_/);
  assert.throws(() => read('sites/staff-workspaces.caddy'), { code: 'ENOENT' });
  assert.equal(statSync(join(target, '.caddy-root.crt')).mode & 0o777, 0o644);
  const originalStaffConfig = staffConfig;
  staffConfig = staffConfig
    .replace(/^STAFF_AGENT_DOMAIN=.*\n/m, '')
    .replaceAll('member"', 'replacement"');
  const manualReuse = deploy('old.example.test', 'e', ['--version', 'v9', '--skip-backup']);
  assert.notEqual(manualReuse.status, 0);
  assert.match(manualReuse.stderr, /staff credential was previously assigned/);
  delete assignments.projectReads[projectKey];
  assignments.seats.user.membershipId = 'replacement';
  staffConfig = originalStaffConfig.replace(
    /^STAFF_AGENT_SEATS=.*$/m,
    `STAFF_AGENT_SEATS=${JSON.stringify(assignments)}`,
  );
  const reused = deploy('old.example.test', 'e', ['--version', 'v9', '--skip-backup']);
  assert.notEqual(reused.status, 0);
  assert.match(reused.stderr, /staff credential was previously assigned/);
  assert.doesNotMatch(read('compose.yaml'), /staff-first-agent:/);
  staffConfig = staffConfig.replace('fixture-first-model-key', 'fixture-before-model-key');
  const earlyRecoveryKey = deploy('old.example.test', 'e', ['--version', 'v9', '--skip-backup']);
  assert.match(earlyRecoveryKey.stderr, /staff credential was previously assigned/);
  staffConfig = staffConfig.replace('fixture-before-model-key', 'fixture-new-model-key');
  run('old.example.test', 'e', ['--version', 'v9', '--skip-backup']);
  staffConfig = staffConfig
    .replace('"membershipId":"replacement"', '"membershipId":"next"')
    .replace('fixture-new-model-key', 'fixture-next-model-key');
  run('old.example.test', 'f', ['--version', 'v10', '--skip-backup']);
  const restoreOldStaff = deploy('old.example.test', 'e', ['--rollback']);
  assert.notEqual(restoreOldStaff.status, 0);
  assert.match(restoreOldStaff.stderr, /rollback would restore different staff access/);
  assert.match(read('release.env'), /RELEASE_VERSION=v10/);
  staffConfig = staffConfig.replace(
    'fixture-long-staff-agent-gate-secret',
    'fixture-rotated-staff-agent-gate-secret',
  );
  run('old.example.test', 'a', ['--version', 'v11', '--skip-backup']);
  assert.match(
    deploy('old.example.test', 'f', ['--rollback']).stderr,
    /rollback would restore different staff access/,
  );
  staffConfig += 'FLAGS_OFF=mcp-server\n';
  run('old.example.test', 'b', ['--version', 'v12', '--skip-backup']);
  assert.match(
    deploy('old.example.test', 'a', ['--rollback']).stderr,
    /rollback would restore different staff access/,
  );
  assert.match(read('release.env'), /RELEASE_VERSION=v12/);
  run('new.example.test', 'c', ['--version', 'v13', '--skip-backup']);
  assert.match(
    deploy('new.example.test', 'b', ['--rollback']).stderr,
    /rollback would restore different staff access/,
  );
  assert.match(read('release.env'), /RELEASE_VERSION=v13/);
  legacyArchive(
    join(target, 'release.prev.tar'),
    read('secrets.env').replace(/^STAFF_RUNTIME_OWNERS_VERSION=.*\n/m, ''),
  );
  assert.match(
    deploy('new.example.test', 'b', ['--rollback']).stderr,
    /rollback cannot verify legacy staff access/,
  );
  assert.match(read('release.env'), /RELEASE_VERSION=v13/);

  target = join(root, 'manual-first');
  mkdirSync(target);
  staffConfig =
    'STAFF_AGENT_SEATS={"orgId":"org","seats":{"user":{"name":"first","membershipId":"member"}}}\n';
  run('new.example.test', 'c', ['--version', 'v1', '--skip-backup']);
  assert.match(read('secrets.env'), /^STAFF_RUNTIME_OWNERS_VERSION=1$/m);
  assert.doesNotMatch(read('secrets.env'), /^STAFF_RUNTIME_KEY_/m);
  staffConfig += 'SSO_STAFF_AGENT_GATE_REDIRECT_URIS=https://manual.example.test/oauth2/callback\n';
  const missingSecret = deploy('new.example.test', 'd', ['--version', 'v2', '--skip-backup']);
  assert.match(missingSecret.stderr, /set SSO_STAFF_AGENT_GATE_SECRET/);
  assert.match(read('release.env'), /RELEASE_VERSION=v1/);

  target = join(root, 'company-mail');
  mkdirSync(target);
  const installedMail = 'COMPOSE_PROFILES=llm-cli,solidtime\n';
  staffConfig = `${installedMail}SMTP_URL=smtp://fixture:original@smtp.example.test\nMAIL_FROM=Orbit <mail@example.test>\n`;
  run('old.example.test', 'a', ['--version', 'v1', '--skip-backup']);
  assert.match(
    read('secrets.env'),
    /^SOLIDTIME_MAIL_URL="smtp:\/\/fixture:original@smtp.example.test:587\?require_tls=true"$/m,
  );
  staffConfig = staffConfig
    .replace('fixture:original', 'fixture:rotated')
    .replace('Orbit <mail', 'New Orbit <mail');
  run('old.example.test', 'b', ['--version', 'v2', '--skip-backup']);
  assert.match(read('secrets.env'), /^SOLIDTIME_MAIL_URL=.*rotated.*$/m);
  assert.match(read('secrets.env'), /^SOLIDTIME_MAIL_FROM_NAME="New Orbit"$/m);
  assert.doesNotMatch(read('secrets.env'), /fixture:original/);
  staffConfig = staffConfig.replace(
    /^MAIL_FROM=.*$/m,
    "MAIL_FROM=Support $TEAM <'help@example.test>",
  );
  run('old.example.test', 'd', ['--version', 'v3', '--skip-backup']);
  const parser = join(root, 'mail-env-check.yaml');
  writeFileSync(parser, 'services:\n  fixture:\n    image: local:fixture\n');
  const interpolated = execFileSync(
    'docker',
    ['compose', '-f', parser, '--env-file', join(target, 'secrets.env'), 'config', '--environment'],
    { encoding: 'utf8', env: { ...process.env, TEAM: 'do not interpolate' } },
  );
  assert.match(interpolated, /^SOLIDTIME_MAIL_FROM_ADDRESS='help@example\.test$/m);
  assert.match(interpolated, /^SOLIDTIME_MAIL_FROM_NAME=Support \$TEAM$/m);
  assert.match(interpolated, /^MAIL_FROM=Support \$TEAM <'help@example\.test>$/m);
  staffConfig = staffConfig.replace(/^MAIL_FROM=.*$/m, `MAIL_FROM="'help@example.test"`);
  run('old.example.test', 'e', ['--version', 'v4', '--skip-backup']);
  const staged = execFileSync(
    'docker',
    [
      'compose',
      '--env-file',
      join(target, '.env'),
      '-f',
      join(target, 'compose.yaml'),
      '--profile',
      'db',
      '--profile',
      'gate',
      '--profile',
      'solidtime',
      'config',
      '--format',
      'json',
    ],
    { encoding: 'utf8', env: { ...process.env, TEMPORAL_DB_PASSWORD: 'fixture-only' } },
  );
  const services = JSON.parse(staged).services;
  for (const name of ['api', 'worker']) {
    assert.equal(services[name].environment.MAIL_FROM, "'help@example.test");
  }
  for (const name of ['solidtime', 'solidtime-queue', 'solidtime-scheduler']) {
    assert.equal(services[name].environment.MAIL_FROM_ADDRESS, "'help@example.test");
  }
  staffConfig = staffConfig.replace(
    /^MAIL_FROM=.*$/m,
    'MAIL_FROM=Help#Desk <help#desk@example.test> # verified sender',
  );
  run('old.example.test', 'f', ['--version', 'v5', '--skip-backup']);
  assert.match(read('secrets.env'), /^MAIL_FROM="Help#Desk <help#desk@example\.test>"$/m);
  assert.match(read('secrets.env'), /^SOLIDTIME_MAIL_FROM_ADDRESS="help#desk@example\.test"$/m);
  staffConfig =
    installedMail +
    'SOLIDTIME_MAILER=smtp\nSOLIDTIME_MAIL_URL=smtp://stale-copy@smtp.example.test\n';
  run('old.example.test', 'c', ['--version', 'v6', '--skip-backup']);
  assert.doesNotMatch(read('secrets.env'), /^SOLIDTIME_MAIL/m);

  const companySmtps =
    'COMPOSE_PROFILES=llm-cli,docmost\nSMTP_URL=smtps://company:p%24ss%23word@smtp.example.test\nMAIL_FROM=Orbit <mail@example.test>\n';
  staffConfig = companySmtps;
  ambientDocmostCompanyMail = '';
  run('old.example.test', 'd', ['--version', 'v7', '--skip-backup']);
  assert.match(read('secrets.env'), /^DOCMOST_COMPANY_MAIL=/m);
  assert.doesNotMatch(read('secrets.env'), /^DOCMOST_COMPANY_SMTP_/m);
  const wikiConfig = (overrides) =>
    JSON.parse(
      execFileSync(
        'docker',
        [
          'compose',
          '--env-file',
          join(target, '.env'),
          '-f',
          join(target, 'compose.yaml'),
          '--profile',
          'db',
          '--profile',
          'docmost',
          'config',
          '--format',
          'json',
        ],
        {
          encoding: 'utf8',
          env: { ...process.env, TEMPORAL_DB_PASSWORD: 'fixture-only', ...overrides },
        },
      ),
    );
  const runtime = wikiConfig();
  const wiki = runtime.services.docmost.environment;
  // Compose's config output escapes dollars so the rendered file can be used as input again.
  const profile = JSON.parse(wiki.DOCMOST_COMPANY_MAIL);
  assert.equal(profile.SMTP_PORT, '465');
  assert.equal(profile.SMTP_HOST, 'smtp.example.test');
  assert.equal(profile.SMTP_PASSWORD, 'p$$ss#word');
  assert.equal(profile.MAIL_FROM_ADDRESS, 'mail@example.test');
  assert.ok(
    runtime.services.docmost.configs.some(
      ({ source, target }) =>
        source === 'docmost_runtime' && target === '/etc/orgfold/docmost-runtime.cjs',
    ),
  );
  assert.match(
    runtime.services.docmost.command.at(-1),
    /NODE_OPTIONS="--require=\/etc\/orgfold\/docmost-runtime\.cjs" exec pnpm start/,
  );
  const partialOverride = wikiConfig({
    DOCMOST_SMTP_HOST: 'other.example.test',
    DOCMOST_SMTP_SECURE: 'false',
    DOCMOST_COMPANY_SMTP_HOST: 'other-derived.example.test',
  }).services.docmost.environment;
  assert.equal(partialOverride.DOCMOST_COMPANY_MAIL, wiki.DOCMOST_COMPANY_MAIL);
  assert.equal(partialOverride.SMTP_PASSWORD, '');

  staffConfig = `${read('secrets.env')}DOCMOST_SMTP_HOST=smtp.dedicated.example.test\n`;
  ambientDocmostCompanyMail = '{"SMTP_HOST":"ambient.example.test"}';
  run('old.example.test', 'e', ['--version', 'v8', '--skip-backup']);
  assert.match(read('secrets.env'), /^DOCMOST_SMTP_HOST=smtp\.dedicated\.example\.test$/m);
  assert.doesNotMatch(read('secrets.env'), /^DOCMOST_COMPANY_/m);
  const manual = wikiConfig().services.docmost.environment;
  assert.equal(manual.SMTP_HOST, 'smtp.dedicated.example.test');
  assert.equal(manual.SMTP_USERNAME, '');
  assert.equal(manual.SMTP_PASSWORD, '');
  ambientDocmostCompanyMail = undefined;

  staffConfig = companySmtps.replace('smtps://', 'smtp://');
  run('old.example.test', 'f', ['--version', 'v9', '--skip-backup']);
  assert.doesNotMatch(read('secrets.env'), /^DOCMOST_COMPANY_/m);

  // ORGFOLD-97: stage the monitoring files from the release. A legacy ops profile stays private.
  staffConfig = 'GRAFANA_PUBLIC_URL=https://grafana.monitor.example.test\n';
  run('monitor.example.test', 'a', ['--version', 'v10', '--skip-backup', '--pending', id]);
  run('monitor.example.test', 'a', ['--rollback']);
  assert.throws(() => read('infra/grafana/dashboards/api.json'), { code: 'ENOENT' });
  run('monitor.example.test', 'a', ['--version', 'v10', '--skip-backup']);
  for (const file of [
    'infra/otel/collector.yaml',
    'infra/otel/alertmanager.sh',
    'infra/grafana/datasources.prod.yaml',
    'infra/grafana/provisioning/dashboards/dashboards.yaml',
    'infra/grafana/dashboards/api.json',
  ])
    assert.equal(read(file), readFileSync(file, 'utf8'));
  assert.match(read('sites/observability.caddy'), /grafana:3000/);
  assert.throws(() => read('sites/ops.caddy'), { code: 'ENOENT' });
  writeFileSync(join(target, 'infra/grafana/dashboards/removed.json'), '{}');
  run('monitor.example.test', 'b', ['--version', 'v11', '--skip-backup', '--pending', id]);
  assert.throws(() => read('infra/grafana/dashboards/removed.json'), { code: 'ENOENT' });
  writeFileSync(join(target, 'infra/grafana/dashboards/candidate.json'), '{}');
  rmSync(join(target, 'infra/grafana/dashboards/api.json'));
  run('monitor.example.test', 'b', ['--rollback']);
  assert.throws(() => read('infra/grafana/dashboards/candidate.json'), { code: 'ENOENT' });
  assert.equal(
    read('infra/grafana/dashboards/api.json'),
    readFileSync('infra/grafana/dashboards/api.json', 'utf8'),
  );
  // Staging uses umask 022 regardless of the developer's checkout permissions.
  assert.equal(statSync(join(target, 'infra/grafana/dashboards/api.json')).mode & 0o777, 0o644);
  assert.match(
    read('compose-up.log'),
    /--force-recreate --wait --wait-timeout 600 otel-collector prometheus grafana alertmanager/,
  );

  // ORGFOLD-86: keep the trace destination, project credentials and tuning together on rollback.
  target = join(root, 'tracing');
  const traces = (mode, host) => `STACK_MODES=langfuse:${mode}
COMPOSE_PROFILES=db,s3${mode === 'install' ? ',llmops' : ''}
LANGFUSE_HOST=${host}
LANGFUSE_PUBLIC_KEY=pk-lf-${mode}
LANGFUSE_SECRET_KEY=sk-lf-${mode}
OTEL_EXPORTER_OTLP_TRACES_HEADERS=manual
OTEL_EXPORTER_OTLP_TRACES_ENDPOINT=https://collector.example.test/v1/traces
`;
  const checkWorker = (mode, host) => {
    const config = JSON.parse(
      execFileSync(
        'docker',
        [
          'compose',
          '-f',
          join(target, 'compose.yaml'),
          '--env-file',
          join(target, '.env'),
          'config',
          '--format',
          'json',
        ],
        { encoding: 'utf8', env: { PATH: process.env.PATH, TEMPORAL_DB_PASSWORD: 'fixture-only' } },
      ),
    );
    const worker = config.services.worker.environment;
    assert.equal(worker.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, `${host}/api/public/otel/v1/traces`);
    const basic = Buffer.from(`pk-lf-${mode}:sk-lf-${mode}`).toString('base64');
    assert.equal(
      worker.OTEL_EXPORTER_OTLP_TRACES_HEADERS,
      `Authorization=Basic%20${basic},x-langfuse-ingestion-version=4`,
    );
    assert.equal(config.services.api.environment.OTEL_EXPORTER_OTLP_TRACES_HEADERS, undefined);
  };
  const localHost = 'http://langfuse-web:3000';
  const externalHost = 'https://traces.example.test';
  const tuning = 'infra/langfuse/clickhouse-low-memory.xml';
  staffConfig = traces('install', localHost);
  run('old.example.test', 'a', ['--version', 'v1', '--skip-backup']);
  checkWorker('install', localHost);
  assert.match(read('sites/llmops.caddy'), /reverse_proxy langfuse-web:3000/);
  assert.equal(read(tuning), readFileSync(tuning, 'utf8'));
  assert.match(read('infra/langfuse/clickhouse-low-memory-users.xml'), /<max_threads>/);
  staffConfig = traces('connect', externalHost);
  run('old.example.test', 'b', ['--version', 'v2', '--skip-backup', '--pending', id]);
  const stopTracing = 'compose stop clickhouse langfuse-worker langfuse-web\n';
  assert.equal(read('stopped.log'), stopTracing);
  assert.equal(read('started.log'), 'api\nshared\n');
  checkWorker('connect', externalHost);
  assert.throws(() => read('sites/llmops.caddy'), { code: 'ENOENT' });
  rmSync(join(target, tuning));
  run('old.example.test', 'a', ['--rollback']);
  assert.equal(read('started.log'), 'api\nclickhouse\nlangfuse-worker\nlangfuse-web\nshared\n');
  assert.equal(read('stopped.log'), stopTracing);
  assert.equal(read(tuning), readFileSync(tuning, 'utf8'));
  checkWorker('install', localHost);
  staffConfig = 'STACK_MODES=langfuse:skip\nOTEL_EXPORTER_OTLP_TRACES_HEADERS=manual\n';
  run('old.example.test', 'c', ['--version', 'v3', '--skip-backup']);
  assert.equal(read('stopped.log'), `${stopTracing}${stopTracing.trim()} shared\n`);
  assert.match(read('secrets.env'), /^OTEL_EXPORTER_OTLP_TRACES_HEADERS=manual$/m);
  assert.doesNotMatch(read('secrets.env'), /x-langfuse-ingestion-version/);

  // ORGFOLD-86: the first connection on a populated host must back up before migrating.
  target = join(root, 'add-backups');
  staffConfig = 'COMPOSE_PROFILES=db\n';
  run('old.example.test', 'a', ['--version', 'v1', '--skip-backup']);
  staffConfig +=
    'STACK_MODES=postgres:install,backups:connect\nCOMPOSE_FILE=compose.yaml:compose.backup.yaml\n';
  run('old.example.test', 'b', ['--version', 'v2']);
  assert.equal(read('backup.log'), 'migrate\nstart\ndiff\nmigrate\n');
  const failureBeforeMigration = deploy(
    'old.example.test',
    'c',
    ['--version', 'v3'],
    'fail-backup',
  );
  assert.match(failureBeforeMigration.stderr, /pre-migration backup failed/);
  rmSync(join(target, 'running-backup'));
  const stopped = deploy('old.example.test', 'c', ['--version', 'v3']);
  assert.match(stopped.stderr, /no running backup sidecar/);
  assert.equal(read('backup.log'), 'migrate\nstart\ndiff\nmigrate\ndiff\n');

  run('old.example.test', 'a', ['--rollback']);
  const firstFailure = deploy('old.example.test', 'b', ['--version', 'v2'], 'fail-backup');
  assert.notEqual(firstFailure.status, 0);
  assert.match(read('backup.log'), /start\ndiff\n$/);
  target = join(root, 'fresh-backups');
  run('old.example.test', 'a', ['--version', 'v1']);
  assert.equal(read('backup.log'), 'migrate\n');
  assert.doesNotMatch(read('deploy.log'), /backup skipped/);
});
