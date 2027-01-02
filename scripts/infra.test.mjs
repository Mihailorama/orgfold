// node --test 'scripts/*.test.mjs' (part of pnpm check:ts). `pnpm run infra` without a server:
// catalog check, answers validation, env rendering, the plan (dry-run) and that no value leaks.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { checkComponents } from './check-components.mjs';
import { docmostMail, solidtimeMail } from './company-mail.mjs';
import {
  catalog,
  checkPlan,
  command,
  connectionFields,
  expandField,
  freshEnvError,
  installationReview,
  option,
  plan,
  previewAddress,
  render,
  rotateErrors,
  summary,
  takeEntered,
  validateAnswers,
} from './infra.mjs';
import { stackConfigRevision } from './stack-revision.mjs';

const answers = () => ({
  env: 'production',
  project: 'app',
  server: { host: '203.0.113.10', admin: 'root', user: 'deploy' },
  domain: 'app.example.com',
  tls: 'ops@example.com',
  images: { repo: 'ghcr.io/mihailorama/orgfold', version: 'v1.0.0' },
  components: {
    postgres: { mode: 'install' },
    s3: { mode: 'install' },
    smtp: { mode: 'connect', MAIL_FROM: 'Workspace <no-reply@example.com>' },
    analytics: { mode: 'connect', POSTHOG_KEY: 'phc_example' },
    llm: {
      mode: 'connect',
      AI_CONTOUR: 'eu',
      AI_PROJECT_SUMMARY_PROVIDER: 'anthropic',
      AI_PROJECT_SUMMARY_MODEL: 'claude-haiku-5-5',
    },
    vault: { mode: 'skip' },
  },
});
test('coding consoles isolate shells and require staff sign-in for every browser origin', () => {
  const compose = readFileSync(new URL('../compose.prod.yaml', import.meta.url), 'utf8');
  const permissive = readFileSync(new URL('../compose.permissive.yaml', import.meta.url), 'utf8');
  const a = answers();
  for (const id of ['t3code', 'paseo', 'bb', 'orca']) {
    const service = compose.split(`\n  ${id}:\n`)[1].split(/\n {2}\S/)[0];
    assert.ok(service.includes(`networks: [${id}]`));
    assert.match(service, /FROM \S+@sha256:[a-f0-9]{64}/);
    assert.doesNotMatch(service, /docker\.sock/);
    assert.ok(permissive.includes(`  ${id}: !reset null`));
    a.components[id] = { mode: 'install' };
    if (id === 'orca') {
      assert.match(service, /ports: \["127\.0\.0\.1:6768:6768"\]/);
      continue;
    }
    assert.doesNotMatch(service, /ports:/);
    assert.ok(validateAnswers(a).some((error) => error.includes(id) && error.includes('gate')));
    const site = readFileSync(new URL(`../deploy/sites/${id}.caddy`, import.meta.url), 'utf8');
    assert.ok(site.includes(`import coding_console ${id}:`));
  }
  const caddy = readFileSync(new URL('../deploy/Caddyfile', import.meta.url), 'utf8');
  assert.match(caddy, /\(coding_console\) \{.*?import gate_check\s+reverse_proxy/s);
  a.components.gate = { mode: 'install' };
  assert.deepEqual(validateAnswers(a), []);
  const { env } = render(a, {});
  assert.equal(env.T3CODE_PUBLIC_URL, 'https://code.app.example.com');
  assert.equal(env.PASEO_PUBLIC_URL, 'https://paseo.app.example.com');
  assert.equal(env.BB_PUBLIC_URL, 'https://bb.app.example.com');
  assert.match(env.PASEO_PASSWORD, /^[a-f0-9]{32}$/);
  assert.equal(render(a, env).env.PASEO_PASSWORD, env.PASEO_PASSWORD);
});

test('Paperclip gives native agent runs an API address inside the container (ORGFOLD-158)', () => {
  const compose = readFileSync(new URL('../compose.prod.yaml', import.meta.url), 'utf8');
  const paperclip = compose.split('\n  paperclip:\n')[1].split('\n  # ---', 1)[0];
  assert.match(paperclip, /^ {6}PAPERCLIP_PUBLIC_URL: /m);
  assert.match(paperclip, /^ {6}PAPERCLIP_API_URL: http:\/\/127\.0\.0\.1:3100$/m);
  assert.match(paperclip, /^ {4}networks: \[paperclip\]$/m);
  assert.match(paperclip, /^ {6}AWS_ACCESS_KEY_ID: \$\{PAPERCLIP_S3_ACCESS_KEY_ID:-\}$/m);
  assert.match(paperclip, /^ {6}AWS_SECRET_ACCESS_KEY: \$\{PAPERCLIP_S3_SECRET_ACCESS_KEY:-\}$/m);
  assert.match(
    compose,
    /paperclip-db:\n {4}profiles: \[paperclip\]\n {4}image: postgres:17-alpine@sha256:[a-f0-9]{64}/,
  );
});

test('Paperclip install and connect both require the staff gate', () => {
  const a = answers();
  a.components.paperclip = { mode: 'install' };
  assert.match(validateAnswers(a).join(' '), /paperclip.*needs gate install/);
  a.components.gate = { mode: 'install' };
  assert.deepEqual(validateAnswers(a), []);
  const installed = render(a, { PAPERCLIP_S3_BUCKET: 'company-paperclip-data' }).env;
  assert.equal(installed.PAPERCLIP_S3_BUCKET, 'company-paperclip-data');
  assert.match(installed.PAPERCLIP_S3_ACCESS_KEY_ID, /^[a-f0-9]{32}$/);
  assert.match(installed.PAPERCLIP_S3_SECRET_ACCESS_KEY, /^[a-f0-9]{48}$/);
  assert.equal(installed.PAPERCLIP_PUBLIC_URL, 'https://paperclip.app.example.com');
  assert.match(installed.PAPERCLIP_DB_PASSWORD, /^[a-f0-9]{48}$/);
  assert.ok(installed.COMPOSE_PROFILES.split(',').includes('paperclip'));

  a.components.paperclip = {
    mode: 'connect',
    PAPERCLIP_PROXY_UPSTREAM: 'https://paperclip-origin.example.com:8443',
  };
  assert.deepEqual(validateAnswers(a), []);
  const connected = render(a, installed).env;
  assert.equal(connected.PAPERCLIP_PUBLIC_URL, installed.PAPERCLIP_PUBLIC_URL);
  assert.equal(connected.PAPERCLIP_PROXY_UPSTREAM, a.components.paperclip.PAPERCLIP_PROXY_UPSTREAM);
  assert.equal(connected.PAPERCLIP_DB_PASSWORD, undefined);
  assert.ok(!connected.COMPOSE_PROFILES.split(',').includes('paperclip'));
  assert.ok(connected.STACK_MODES.split(',').includes('paperclip:connect'));
  assert.equal(connected.PAPERCLIP_SECRETS_MASTER_KEY, installed.PAPERCLIP_SECRETS_MASTER_KEY);
  const resumed = render(
    { ...a, components: { ...a.components, paperclip: { mode: 'install' } } },
    connected,
    { previous: a },
  ).env;
  assert.equal(resumed.PAPERCLIP_SECRETS_MASTER_KEY, installed.PAPERCLIP_SECRETS_MASTER_KEY);
  assert.equal(resumed.PAPERCLIP_PROXY_UPSTREAM, undefined);
  const skipped = { ...a, components: { ...a.components, paperclip: { mode: 'skip' } } };
  assert.equal(render(skipped, installed).env.PAPERCLIP_S3_BUCKET, 'company-paperclip-data');

  a.components.paperclip.PAPERCLIP_PROXY_UPSTREAM = 'https://origin.example.com/board';
  assert.match(validateAnswers(a).join(' '), /PAPERCLIP_PROXY_UPSTREAM/);
  a.components.gate.mode = 'skip';
  assert.match(validateAnswers(a).join(' '), /paperclip.*needs gate install/);
});

const secrets = {
  SMTP_URL: 'smtp://local-dev-user:local-dev-pass@smtp.example.com:587',
  ANTHROPIC_API_KEY: 'local-dev-anthropic-key',
};
const backups = {
  mode: 'connect',
  BACKUP_S3_ENDPOINT: 'storage.example.com',
  BACKUP_S3_BUCKET: 'offsite-fixture',
};
const backupKeys = {
  BACKUP_S3_ACCESS_KEY_ID: 'local-dev-repository-id',
  BACKUP_S3_SECRET_ACCESS_KEY: 'local-dev-repository-key',
};

test('ORGFOLD-162: DBHub owns a separate reader, copy and bearer token across install/connect', () => {
  const component = catalog.find(({ id }) => id === 'dbhub');
  for (const command of Object.values(component.verify))
    assert.equal(spawnSync('sh', ['-n', '-c', command]).status, 0);
  const a = answers();
  a.components.dbhub = { mode: 'install' };
  assert.ok(validateAnswers(a).includes('components.dbhub: install needs gate install'));
  a.components.gate = { mode: 'install' };
  assert.deepEqual(validateAnswers(a), []);
  const first = render(a, {}, { secrets }).env;
  for (const key of ['DBHUB_AUTH_TOKEN', 'DBHUB_COPY_ADMIN_PASSWORD', 'DBHUB_COPY_READER_PASSWORD'])
    assert.match(first[key], /^[a-f0-9]{64}$/);
  assert.equal(
    new Set([
      first.DBHUB_AUTH_TOKEN,
      first.DBHUB_COPY_ADMIN_PASSWORD,
      first.DBHUB_COPY_READER_PASSWORD,
    ]).size,
    3,
  );
  const repeated = render(a, first, { secrets }).env;
  assert.equal(repeated.DBHUB_COPY_READER_PASSWORD, first.DBHUB_COPY_READER_PASSWORD);
  assert.equal(repeated.DBHUB_AUTH_TOKEN, first.DBHUB_AUTH_TOKEN);
  const rotated = render(a, first, { secrets, rotate: ['DBHUB_AUTH_TOKEN'] }).env;
  assert.notEqual(rotated.DBHUB_AUTH_TOKEN, first.DBHUB_AUTH_TOKEN);
  assert.equal(rotated.DBHUB_COPY_READER_PASSWORD, first.DBHUB_COPY_READER_PASSWORD);
  a.components.dbhub = {
    mode: 'connect',
    DBHUB_URL: 'https://copy.example.com',
  };
  assert.ok(render(a, first, { secrets }).missing.includes('DBHUB_CONNECT_TOKEN'));
  const connected = render(a, first, {
    secrets: { ...secrets, DBHUB_CONNECT_TOKEN: 'external-token-'.repeat(4) },
  }).env;
  assert.equal(connected.DBHUB_URL, 'https://copy.example.com');
  assert.equal(connected.DBHUB_COPY_ADMIN_PASSWORD, first.DBHUB_COPY_ADMIN_PASSWORD);
  assert.equal(connected.DBHUB_COPY_READER_PASSWORD, first.DBHUB_COPY_READER_PASSWORD);
  assert.equal(connected.DBHUB_AUTH_TOKEN, undefined);
  assert.equal(
    render(a, connected, { secrets }).env.DBHUB_CONNECT_TOKEN,
    connected.DBHUB_CONNECT_TOKEN,
  );
  a.components.dbhub.DBHUB_URL = 'https://other.example.com';
  assert.ok(render(a, connected, { secrets }).missing.includes('DBHUB_CONNECT_TOKEN'));
  a.components.dbhub = { mode: 'install' };
  const installedAgain = render(a, connected, { secrets }).env;
  assert.match(installedAgain.DBHUB_AUTH_TOKEN, /^[a-f0-9]{64}$/);
  assert.equal(installedAgain.DBHUB_COPY_READER_PASSWORD, first.DBHUB_COPY_READER_PASSWORD);
  a.components.dbhub = { mode: 'skip' };
  const skipped = render(a, first, { secrets }).env;
  a.components.dbhub = { mode: 'install' };
  assert.equal(
    render(a, skipped, { secrets }).env.DBHUB_COPY_ADMIN_PASSWORD,
    first.DBHUB_COPY_ADMIN_PASSWORD,
  );
  assert.ok(!connected.COMPOSE_PROFILES.split(',').includes('dbhub'));
  const configured = JSON.parse(
    execFileSync(
      'docker',
      ['compose', '-f', 'compose.prod.yaml', '--profile', 'dbhub', 'config', '--format', 'json'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          IMAGE_API: 'fixture:test',
          IMAGE_WEB: 'fixture:test',
          IMAGE_WORKER: 'fixture:test',
          APP_DOMAIN: 'example.test',
          CADDY_TLS: 'internal',
          ...first,
        },
      },
    ),
  );
  assert.deepEqual(Object.keys(configured.services.dbhub.environment).sort(), [
    'DBHUB_AUTH_TOKEN',
    'DBHUB_PUBLIC_URL',
    'DBHUB_READER_PASSWORD',
  ]);
  assert.deepEqual(Object.keys(configured.services['dbhub-copy'].networks), ['analytics-copy']);
  assert.equal(configured.networks['analytics-copy'].internal, true);
  assert.ok(!configured.services.dbhub.ports?.length);
  assert.ok(!configured.services['dbhub-copy'].ports?.length);
  assert.ok(!Object.hasOwn(configured.services.caddy.networks, 'analytics-copy'));
  for (const service of ['dbhub', 'dbhub-copy'])
    assert.match(configured.services[service].image, /@sha256:[a-f0-9]{64}$/);
});

test('ORGFOLD-162: generated database and bearer secrets never belong in answers', () => {
  const a = answers();
  a.components.gate = { mode: 'install' };
  for (const mode of ['install', 'connect', 'skip']) {
    for (const key of [
      'DBHUB_AUTH_TOKEN',
      'DBHUB_COPY_ADMIN_PASSWORD',
      'DBHUB_COPY_READER_PASSWORD',
    ]) {
      a.components.dbhub = {
        mode,
        DBHUB_URL: 'https://copy.example.com',
        [key]: 'local-dev-secret',
      };
      assert.ok(validateAnswers(a).some((error) => error.includes(`${key}: a secret`)));
    }
  }
});

test('preview addresses require a single public IPv4 server', () => {
  assert.equal(previewAddress(['1.2.3.4']), '1-2-3-4.sslip.io');
  for (const ips of [
    [],
    ['::1'],
    ['127.0.0.1'],
    ['192.168.1.4'],
    ['100.64.1.1'],
    ['1.2.3.4', '5.6.7.8'],
  ]) {
    assert.equal(previewAddress(ips), undefined);
  }
});

test('ORGFOLD-99: path-based S3 endpoints keep the signing path separate from the browser origin', () => {
  const a = answers();
  const endpoint = 'https://storage.example.test/storage/v1/s3';
  a.components.s3 = {
    mode: 'connect',
    S3_ENDPOINT: endpoint,
    S3_PUBLIC_ENDPOINT: endpoint,
  };
  assert.deepEqual(validateAnswers(a), []);
  const { env } = render(a, {}, { secrets });
  assert.equal(env.S3_PUBLIC_ENDPOINT, endpoint);
  assert.equal(env.S3_PUBLIC_ORIGIN, 'https://storage.example.test');
});

test('ORGFOLD-99: Solidtime install requires the private Postgres and operator gate', () => {
  const a = answers();
  a.components.solidtime = { mode: 'install' };
  assert.match(validateAnswers(a).join('\n'), /gate.*install/);
  a.components.gate = { mode: 'install' };
  assert.deepEqual(validateAnswers(a), []);
  const { env } = render(a, {}, { secrets });
  assert.equal(env.SOLIDTIME_URL, 'https://time.app.example.com');
  assert.match(env.SOLIDTIME_DB_PASSWORD, /^[a-f0-9]{48}$/);
  assert.ok(env.COMPOSE_PROFILES.split(',').includes('solidtime'));
  const configured = {
    ...env,
    SOLIDTIME_REPORT_ORG_ID: 'fixture-org',
    SOLIDTIME_API_TOKEN: 'fixture-token',
  };
  const rerun = render(a, configured, { secrets }).env;
  for (const key of ['SOLIDTIME_DB_PASSWORD', 'SOLIDTIME_REPORT_ORG_ID', 'SOLIDTIME_API_TOKEN']) {
    assert.equal(rerun[key], configured[key]);
  }
});

test('ORGFOLD-98: installed Solidtime reuses the company mail profile without weakening TLS', () => {
  const a = answers();
  a.product = { name: 'Orbit' };
  a.components.solidtime = { mode: 'install' };
  a.components.gate = { mode: 'install' };
  const input = {
    ...secrets,
    SMTP_URL: 'smtp://fixture:p%24ss@smtp.example.test:587?verify_peer=0&auto_tls=false',
  };
  const out = render(a, {}, { secrets: input });
  assert.deepEqual(out.invalid, []);
  assert.equal(out.env.SOLIDTIME_MAIL_URL, undefined);
  const runtime = solidtimeMail(out.env);
  assert.equal(runtime.SOLIDTIME_MAILER, 'smtp');
  assert.equal(runtime.SOLIDTIME_MAIL_FROM_ADDRESS, 'no-reply@example.com');
  assert.equal(runtime.SOLIDTIME_MAIL_FROM_NAME, 'Workspace');
  assert.equal(
    runtime.SOLIDTIME_MAIL_URL,
    'smtp://fixture:p%24ss@smtp.example.test:587?require_tls=true',
  );
  const implicit = render(a, out.env, {
    secrets: { ...input, SMTP_URL: 'smtps://fixture:credential@smtp.example.test' },
  });
  assert.equal(
    solidtimeMail(implicit.env).SOLIDTIME_MAIL_URL,
    'smtp://fixture:credential@smtp.example.test:465?scheme=smtps',
  );
  const quotedSmtp = '"smtp://fixture:credential@smtp.example.test:587"';
  const kept = render(
    a,
    { ...out.env, SMTP_URL: quotedSmtp },
    { secrets: { ...input, SMTP_URL: undefined } },
  );
  assert.deepEqual(kept.invalid, []);
  assert.equal(kept.env.SMTP_URL, quotedSmtp);
  assert.equal(solidtimeMail(kept.env).SMTP_URL, 'smtp://fixture:credential@smtp.example.test:587');
  const development = render(a, out.env, {
    secrets: { ...input, SMTP_URL: 'smtp://mailpit:1025?tls=none' },
  });
  assert.equal(
    solidtimeMail(development.env).SOLIDTIME_MAIL_URL,
    'smtp://mailpit:1025?auto_tls=false',
  );
  const unsafe = render(a, out.env, {
    secrets: { ...input, SMTP_URL: 'smtp://fixture:credential@smtp.example.test?tls=none' },
  });
  assert.ok(unsafe.invalid.includes('SMTP_URL'));
  assert.equal(unsafe.env.SOLIDTIME_MAIL_URL, undefined);
  a.components.smtp = { mode: 'skip' };
  assert.deepEqual(solidtimeMail(render(a, out.env, { secrets }).env), {});
  a.components.smtp = answers().components.smtp;
  a.components.solidtime = { mode: 'connect', SOLIDTIME_URL: 'https://time.example.test' };
  assert.deepEqual(solidtimeMail(render(a, out.env, { secrets }).env), {});
});

test('ORGFOLD-98: Docmost only inherits company mail with implicit TLS', () => {
  const input = {
    COMPOSE_PROFILES: 'docmost',
    SMTP_URL: 'smtps://wiki%40example.test:p%24ss@smtp.example.test',
    MAIL_FROM: 'Orbit <company@example.test>',
  };
  const mail = JSON.parse(docmostMail(input).DOCMOST_COMPANY_MAIL);
  assert.equal(mail.SMTP_USERNAME, 'wiki@example.test');
  assert.equal(mail.SMTP_PASSWORD, 'p$ss');
  assert.equal(mail.SMTP_PORT, '465');
  assert.equal(mail.MAIL_FROM_ADDRESS, 'company@example.test');
  assert.deepEqual(docmostMail({ ...input, COMPOSE_PROFILES: 'llm-cli' }), {});
  assert.deepEqual(docmostMail({ ...input, DOCMOST_SMTP_HOST: 'manual.example.test' }), {});
  assert.deepEqual(docmostMail({ ...input, SMTP_URL: 'smtp://smtp.example.test:587' }), {});
  assert.deepEqual(docmostMail({ ...input, SMTP_URL: 'smtps://smtp.example.test?tls=none' }), {});
  assert.throws(
    () => docmostMail({ ...input, SMTP_URL: 'smtps://user:p%0Ass@smtp.example.test' }),
    { message: 'SMTP_URL' },
  );
});

test('ORGFOLD-99: Solidtime credentials stay with the instance that issued them', () => {
  const installed = answers();
  installed.components.solidtime = { mode: 'install' };
  const current = {
    ...render(installed, {}, { secrets }).env,
    SOLIDTIME_REPORT_ORG_ID: 'old-org',
    SOLIDTIME_API_TOKEN: 'old-token',
  };
  const connected = answers();
  connected.components.solidtime = {
    mode: 'connect',
    SOLIDTIME_URL: 'https://time.example.test/',
  };
  const changed = render(connected, current, { secrets, previous: installed });
  assert.deepEqual(changed.missing, ['SOLIDTIME_API_TOKEN']);
  assert.equal(changed.env.SOLIDTIME_API_TOKEN, undefined);
  assert.equal(changed.env.SOLIDTIME_REPORT_ORG_ID, undefined);

  const external = {
    ...current,
    STACK_MODES: changed.env.STACK_MODES,
    SOLIDTIME_URL: 'https://time.example.test',
  };
  const same = render(connected, external, { secrets });
  assert.deepEqual(same.missing, []);
  assert.equal(same.env.SOLIDTIME_API_TOKEN, 'old-token');
  assert.equal(same.env.SOLIDTIME_REPORT_ORG_ID, 'old-org');

  connected.components.solidtime.SOLIDTIME_URL = 'https://other.example.test';
  const moved = render(connected, external, {
    secrets: { ...secrets, SOLIDTIME_API_TOKEN: 'new-token' },
  });
  assert.equal(moved.env.SOLIDTIME_API_TOKEN, 'new-token');
  assert.equal(moved.env.SOLIDTIME_REPORT_ORG_ID, undefined);
  assert.equal(render(installed, external, { secrets }).env.SOLIDTIME_API_TOKEN, undefined);

  const movedInstall = answers();
  movedInstall.components.solidtime = { mode: 'install' };
  movedInstall.server.host = 'another.example.test';
  const fresh = render(movedInstall, current, { secrets, previous: installed }).env;
  assert.equal(fresh.SOLIDTIME_API_TOKEN, undefined);
  assert.equal(fresh.SOLIDTIME_REPORT_ORG_ID, undefined);
});

test('ORGFOLD-142: Hermes uses a separate model credential that survives a repeated setup', () => {
  const a = answers();
  const { env } = render(a, {}, { secrets });
  assert.match(env.LLM_CLI_HERMES_TOKEN, /^[a-f0-9]{64}$/);
  assert.notEqual(env.LLM_CLI_HERMES_TOKEN, env.LLM_CLI_TOKEN);
  assert.equal(render(a, env, { secrets }).env.LLM_CLI_HERMES_TOKEN, env.LLM_CLI_HERMES_TOKEN);
  a.components.hermes = { mode: 'install' };
  const legacy = {
    ...env,
    COMPOSE_PROFILES: `${env.COMPOSE_PROFILES},hermes`,
    HERMES_LLM_API_KEY: env.LLM_CLI_TOKEN,
  };
  delete legacy.LLM_CLI_HERMES_TOKEN;
  const upgraded = render(a, legacy, { secrets }).env;
  assert.notEqual(upgraded.LLM_CLI_TOKEN, env.LLM_CLI_TOKEN);
  assert.equal(upgraded.HERMES_LLM_API_KEY, undefined);
  assert.equal(
    render(a, { ...legacy, HERMES_LLM_API_KEY: 'custom-provider-key' }, { secrets }).env
      .HERMES_LLM_API_KEY,
    'custom-provider-key',
  );
});

test('ORGFOLD-98: changing a connection invalidates approval with identical component modes', () => {
  const { env } = render(answers(), {}, { secrets });
  const approval = stackConfigRevision(env);
  const plan = {
    status: 'approved',
    stackVersion: approval,
    actions: [{ component: 'crm', mode: 'connect' }],
  };
  assert.match(approval, /^[a-f\d]{64}$/);
  assert.deepEqual(checkPlan(plan, env.STACK_MODES, approval), { crm: 'connect' });
  const changed = stackConfigRevision({ ...env, SMTP_URL: 'smtp://another-host.test:587' });
  assert.match(checkPlan(plan, env.STACK_MODES, changed), /the stack changed/);
});

test('ORGFOLD-98: an older approval cannot supply its connection host from the local catalog', () => {
  const a = answers();
  a.components.analytics.POSTHOG_HOST = 'https://us.i.posthog.com';
  assert.throws(
    () => takeEntered(a, {}, { analytics: { POSTHOG_KEY: 'phc_fixture' } }, ['analytics']),
    /POSTHOG_HOST is missing from the approved plan/,
  );
  assert.equal(a.components.analytics.POSTHOG_HOST, 'https://us.i.posthog.com');
});

test('ORGFOLD-99: preserve manual Linear settings, and restore the prior tracker on disconnect', () => {
  const a = answers();
  const configured = {
    TRACKER: 'linear',
    LINEAR_TEAM_ID: 'b8013176-c78b-4094-aa56-c30ac3d274ee',
    LINEAR_API_KEY: 'local-dev-linear-key',
  };
  for (const [key, value] of Object.entries(configured)) {
    assert.equal(render(a, configured, { secrets }).env[key], value);
  }
  a.components.linear = { mode: 'connect', LINEAR_TEAM_ID: configured.LINEAR_TEAM_ID };
  const enabled = render(
    a,
    { TRACKER: 'github' },
    {
      secrets: { ...secrets, LINEAR_API_KEY: configured.LINEAR_API_KEY },
    },
  ).env;
  assert.equal(enabled.TRACKER, 'linear');
  assert.equal(enabled.LINEAR_PREVIOUS_TRACKER, 'github');
  const disabled = render(answers(), enabled, { secrets, previous: a }).env;
  assert.equal(disabled.TRACKER, 'github');
  assert.equal(disabled.LINEAR_API_KEY, undefined);
});

test('apply keeps installed images and source setup reuses matching builds on the target', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-apply-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const a = answers();
  a.server.host = '127.0.0.1';
  a.domain = 'orgfold.localhost';
  a.tls = 'internal';
  a.images.source = 'server';
  a.components.llm = { mode: 'skip' };
  a.components.gate = { mode: 'install' };
  const answersFile = join(dir, 'answers.json');
  const envFile = join(dir, 'fake.env');
  const source = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
  const out = render(a, {}, { secrets, source });
  writeFileSync(
    join(dir, 'release-manifest'),
    `RELEASE_VERSION=v1.0.0\nINSTALLER_COMMIT=${source}\nMANIFEST_SHA=${'b'.repeat(64)}\n`,
  );
  writeFileSync(answersFile, JSON.stringify(a));
  writeFileSync(
    envFile,
    Object.entries(out.env)
      .map(([k, v]) => `${k}=${v}\n`)
      .join(''),
  );
  writeFileSync(
    join(dir, 'plan.json'),
    JSON.stringify({
      status: 'approved',
      stackVersion: stackConfigRevision(out.env),
      liveVersion: stackConfigRevision(out.env),
      liveModes: out.env.STACK_MODES,
      revision: 'a'.repeat(64),
      actions: [{ component: 'crm', mode: 'install' }],
    }),
  );
  const executable = (name, script) =>
    writeFileSync(join(dir, name), `#!/bin/sh\nset -eu\n${script}\n`, { mode: 0o700 });
  executable('age-keygen', 'exit 0');
  executable(
    'sops',
    'case "$*" in *decrypt*) for arg do file=$arg; done; cat "$file";; *encrypt*) cat;; esac',
  );
  executable(
    'ssh',
    `if [ "$1" = -G ]; then echo 'hostname 127.0.0.1'; exit 0; fi
for arg do command=$arg; done
case "$command" in
  *'sha256sum < release.env'*) cat "$ORGFOLD_TEST_DIR/release-manifest";;
  *stack-plan.ts*" get "*) cat "$ORGFOLD_TEST_DIR/plan.json";;
  *stack-plan.ts*" claim "*) echo claim >> "$ORGFOLD_TEST_DIR/trace"; echo '{}';;
  *stack-plan.ts*" release "*) echo release >> "$ORGFOLD_TEST_DIR/trace"; echo '{}';;
  *stack-plan.ts*" applied "*) echo applied >> "$ORGFOLD_TEST_DIR/trace"; echo '{}';;
  *'twenty curl'*|*'solidtime curl'*) echo verify >> "$ORGFOLD_TEST_DIR/trace"; test "$ORGFOLD_TEST_VERIFY" = pass;;
  *'backup pgbackrest check'*) echo check-backup >> "$ORGFOLD_TEST_DIR/trace";;
  *'tar -'*'-C "$scratch"'*) sh -c "$command";;
  *'sh -s')
    script=$(cat)
    echo "$script" >> "$ORGFOLD_TEST_DIR/remote-scripts"
    case "$script" in *'deployment changed before verification completed'*)
      echo accept >> "$ORGFOLD_TEST_DIR/trace";;
    esac;;
esac`,
  );
  executable(
    'docker',
    `for arg do tag=$arg; done
case "$*" in
  build*) test -f apps/api/Dockerfile && test ! -e .git
          test "$(ls -ld packages/db/src/migrate.ts | cut -c8)" = r
          test -f "$DEPLOY_PATH/.source-build.lock"
          if flock -n "$DEPLOY_PATH/.source-build.lock" true; then exit 1; fi
          previous=
          for arg do
            if [ "$previous" = -t ]; then tag=$arg; break; fi
            previous=$arg
          done
          touch "$ORGFOLD_TEST_DIR/$tag"
          echo "$*" >> "$ORGFOLD_TEST_DIR/trace";;
  'image inspect '*) test -f "$ORGFOLD_TEST_DIR/$tag"
    case "$tag" in
      *-api) printf 'sha256:%064d\\n' 1;;
      *-worker) printf 'sha256:%064d\\n' 2;;
      *-web) printf 'sha256:%064d\\n' 3;;
    esac;;
  *) exit 1;;
esac`,
  );
  const apply = (verify, usePlan = true, siteUrl = 'https://site.example.test') =>
    spawnSync(
      process.execPath,
      [
        'scripts/infra.mjs',
        ...(usePlan ? ['apply', 'b8013176-c78b-4094-aa56-c30ac3d274ee'] : []),
        '--answers',
        answersFile,
        '--yes',
        '--secrets-stdin',
      ],
      {
        encoding: 'utf8',
        input: Object.entries(backupKeys)
          .map(([k, v]) => `${k}=${v}\n`)
          .join(''),
        env: {
          PATH: `${dir}:${process.env.PATH}`,
          GIT_CONFIG_COUNT: '1',
          GIT_CONFIG_KEY_0: 'tar.umask',
          GIT_CONFIG_VALUE_0: '0077',
          SOPS_AGE_RECIPIENTS: 'inert-fixture',
          DEPLOY_PATH: join(dir, 'installed'),
          DEPLOY_ENV_FILE: envFile,
          ORGFOLD_TEST_DIR: dir,
          ORGFOLD_TEST_VERIFY: verify,
          VITE_SITE_URL: siteUrl,
        },
      },
    );
  const trace = () => readFileSync(join(dir, 'trace'), 'utf8').trim().split('\n');
  const originalEnv = readFileSync(envFile, 'utf8');
  writeFileSync(answersFile, JSON.stringify({ ...a, product: { name: 'Different product' } }));
  const unauthorized = apply('pass');
  assert.equal(unauthorized.status, 1);
  assert.match(unauthorized.stderr, /settings outside the approved actions changed/);
  assert.equal(readFileSync(envFile, 'utf8'), originalEnv);
  writeFileSync(answersFile, JSON.stringify(a));
  const failed = apply('fail');
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /checks?\(s\) failed/);
  assert.deepEqual(trace().slice(-2), ['verify', 'release']);
  assert.equal(readFileSync(envFile, 'utf8'), originalEnv);
  assert.equal(trace().filter((line) => line.startsWith('build ')).length, 0);
  assert.match(
    readFileSync(join(dir, 'remote-scripts'), 'utf8'),
    /cp release\.env release\.env\.next/,
  );
  assert.equal(trace().includes('applied'), false);
  const retried = apply('pass');
  assert.equal(retried.status, 0, retried.stderr);
  assert.deepEqual(
    trace().filter((line) => !line.startsWith('build ')),
    ['claim', 'verify', 'release', 'claim', 'verify', 'accept', 'applied'],
  );
  const verifiedEnv = readFileSync(envFile, 'utf8');
  const setup = JSON.parse(readFileSync(answersFile, 'utf8'));
  setup.product = { name: 'A new name' };
  writeFileSync(answersFile, JSON.stringify(setup));
  const failedSetup = apply('fail', false);
  assert.equal(failedSetup.status, 1, failedSetup.stderr);
  assert.match(failedSetup.stderr, /Candidate retained at .*candidate\.enc\.env/);
  assert.equal(readFileSync(envFile, 'utf8'), verifiedEnv);
  assert.equal(trace().filter((line) => line === 'accept').length, 1);
  assert.equal(trace().filter((line) => line.startsWith('build ')).length, 3);
  assert.match(
    trace().find((line) => line.includes('apps/web/Dockerfile')),
    /VITE_SITE_URL=https:\/\/site\.example\.test.*orgfold-source:v2-/,
  );
  const stage = readFileSync(join(dir, 'remote-scripts'), 'utf8');
  const encodedRelease = /printf %s '([^']+)' \| base64 -d > 'release.env.next'/.exec(stage)?.[1];
  assert.ok(encodedRelease);
  const release = Buffer.from(encodedRelease, 'base64').toString('utf8');
  for (const [i, name] of ['API', 'WORKER', 'WEB'].entries()) {
    assert.match(
      release,
      new RegExp(`^IMAGE_${name}=sha256:${String(i + 1).padStart(64, '0')}$`, 'm'),
    );
  }
  const repeated = apply('pass', false);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.match(repeated.stderr, /no backups configured .*--skip-backup/);
  assert.match(stage, /backup skipped \(--skip-backup\)/);
  assert.ok(!trace().includes('check-backup'));
  assert.equal(trace().filter((line) => line.startsWith('build ')).length, 3);
  setup.components.backups = backups;
  writeFileSync(answersFile, JSON.stringify(setup));
  writeFileSync(join(dir, 'remote-scripts'), '');
  const changedBuildArgs = apply('pass', false, 'https://new.example.test');
  assert.equal(changedBuildArgs.status, 0, changedBuildArgs.stderr);
  const connected = readFileSync(join(dir, 'remote-scripts'), 'utf8');
  assert.doesNotMatch(connected + changedBuildArgs.stderr, /--skip-backup/);
  assert.match(connected, /backup\.sh diff/);
  assert.deepEqual(trace().slice(-3), ['check-backup', 'verify', 'accept']);
  assert.match(readFileSync(envFile, 'utf8'), /^COMPOSE_FILE=compose.yaml:compose.backup.yaml$/m);
  for (const value of Object.values(backupKeys))
    assert.ok(
      !(
        changedBuildArgs.stdout +
        changedBuildArgs.stderr +
        readFileSync(answersFile, 'utf8')
      ).includes(value),
    );
  const builds = trace().filter((line) => line.startsWith('build '));
  assert.equal(builds.length, 4);
  assert.match(builds.at(-1), /VITE_SITE_URL=https:\/\/new\.example\.test.*apps\/web\/Dockerfile/);
  // The derived runtime changes must not broaden the approved canonical settings.
  writeFileSync(envFile, originalEnv);
  writeFileSync(answersFile, JSON.stringify(a));
  let canonical = out.env;
  for (const mode of ['install', 'skip']) {
    writeFileSync(
      join(dir, 'plan.json'),
      JSON.stringify({
        status: 'approved',
        stackVersion: stackConfigRevision(canonical),
        liveVersion: stackConfigRevision(canonical),
        liveModes: canonical.STACK_MODES,
        revision: 'a'.repeat(64),
        actions: [{ component: 'solidtime', mode }],
      }),
    );
    const result = apply('pass');
    assert.equal(result.status, 0, result.stderr);
    const stored = readFileSync(envFile, 'utf8');
    assert.doesNotMatch(stored, /^SOLIDTIME_MAIL/m);
    assert.match(stored, new RegExp(`solidtime:${mode}`));
    canonical = Object.fromEntries(
      stored
        .trim()
        .split('\n')
        .map((line) => {
          const divider = line.indexOf('=');
          return [line.slice(0, divider), line.slice(divider + 1)];
        }),
    );
  }
});

test('the catalog covers every prod profile and example.env key', () => {
  const profiles = [
    'db',
    's3',
    'vault',
    'analytics',
    'ops',
    'observability',
    'pii',
    'llm-cli',
    'booking',
    'support',
    'crm',
    'gate',
    'openhands',
    'bolt',
    'hermes',
    'paperclip',
    't3code',
    'paseo',
    'bb',
    'orca',
    'dbhub',
    'allure',
    'reportportal',
    'openseo',
    'docmost',
    'solidtime',
  ];
  const ok = checkComponents(catalog, profiles, ['DATABASE_URL']);
  assert.deepEqual(ok, []);
  const bad = checkComponents(catalog, [...profiles, 'newthing'], ['DATABASE_URL', 'NEW_KEY']);
  assert.deepEqual(bad.slice(-2), [
    'compose.prod.yaml profile newthing: no component',
    'deploy/env/example.env NEW_KEY: no component',
  ]);
  const broken = [{ id: 'x', tier: 'core', description: 'x', modes: ['install'], install: {} }];
  assert.match(checkComponents(broken, [], []).join(), /install needs ramMiB/);
  const offer = {
    name: 'X',
    url: 'https://example.com/pricing',
    free: '1 GB',
    checked: '2026-11-17',
  };
  const offers = (o, modes = ['connect']) => [
    { id: 'x', title: 'X', tier: 'optional', description: 'x', modes, offers: [o] },
  ];
  assert.deepEqual(checkComponents(offers(offer), [], []), []);
  assert.match(checkComponents(offers(offer, ['install']), [], []).join(), /without a connect/);
  assert.match(checkComponents(offers({ ...offer, checked: 'soon' }), [], []).join(), /checked/);
});

test('answers: valid ones pass, secrets and wrong choices are refused', () => {
  assert.deepEqual(validateAnswers(answers()), []);
  const a = answers();
  a.components.smtp.SMTP_URL = 'smtp://x@y';
  a.components.vault = { mode: 'install' };
  a.components.postgres.mode = 'connect';
  a.components.llm.AI_PROJECT_SUMMARY_MODEL = 'gpt-0';
  a.components.nope = { mode: 'skip' };
  a.components.booking = { mode: 'install' };
  delete a.components.s3;
  a.tls = 'not an email';
  const errors = validateAnswers(a).join('\n');
  for (const re of [
    /smtp\.SMTP_URL: a secret, never in answers \(use INFRA_SMTP_URL\)/,
    /vault: install needs postgres install/,
    /postgres\.TEMPORAL_DB_HOST: missing/,
    /llm\.AI_PROJECT_SUMMARY_MODEL: one of claude-haiku-5-5, claude-sonnet-5-5/,
    /components\.nope: unknown/,
    /booking: not available yet/,
    /components\.s3: install\|connect/,
    /tls: e-mail or internal/,
  ]) {
    assert.match(errors, re);
  }
  // Fresh setup can defer mail when it has an operator eligible for the SSH-only link.
  const noMail = answers();
  noMail.components.smtp = { mode: 'skip' };
  assert.match(validateAnswers(noMail).join('\n'), /name the first operator when deferring SMTP/);
  noMail.operators = 'owner@example.test';
  assert.deepEqual(validateAnswers(noMail), []);
  const deferred = render(noMail, render(answers(), {}, { secrets }).env).env;
  assert.match(deferred.STACK_MODES, /smtp:skip/);
  assert.equal(deferred.SMTP_URL, undefined);
  assert.equal(deferred.MAIL_FROM, undefined);
  delete noMail.components.smtp;
  assert.match(validateAnswers(noMail).join('\n'), /components\.smtp/);
});

test('render: secrets generated once, kept, rotated on request; derived values follow', () => {
  const first = render(answers(), {}, { secrets });
  const { env } = first;
  assert.deepEqual(first.missing, []);
  assert.equal(env.COMPOSE_PROFILES, 'db,s3,llm-cli');
  // the console's stack page reads how each component runs; every available one is listed
  assert.match(
    env.STACK_MODES,
    /^core:install,postgres:install,s3:install,smtp:connect,.*crm:skip,wiki:skip$/,
  );
  assert.equal(env.DEPLOY_HOST, 'deploy@203.0.113.10');
  assert.match(env.BETTER_AUTH_SECRET, /^[0-9a-f]{64}$/);
  assert.match(env.WEBHOOK_ENCRYPTION_KEYS, /^k1:[0-9a-f]{64}$/);
  assert.equal(
    env.MIGRATION_DATABASE_URL,
    `postgres://postgres:${env.POSTGRES_PASSWORD}@postgres:5432/app`,
  );
  assert.equal(env.TEMPORAL_DB_PASSWORD, env.POSTGRES_PASSWORD);
  assert.equal(env.S3_PUBLIC_ENDPOINT, 'https://s3.app.example.com');
  assert.equal(env.POSTHOG_HOST, 'https://eu.i.posthog.com'); // default
  assert.equal(env.ANTHROPIC_API_KEY, secrets.ANTHROPIC_API_KEY); // @apiKey -> provider's key
  assert.ok(first.generated.includes('DATABASE_URL') && !first.generated.includes('S3_REGION'));

  const current = { ...env, SENTRY_DSN: 'https://k@sentry.example.com/1' };
  const again = render(answers(), current, { rotate: ['BETTER_AUTH_SECRET'] });
  assert.equal(again.env.POSTGRES_PASSWORD, env.POSTGRES_PASSWORD); // kept
  assert.equal(again.env.SMTP_URL, secrets.SMTP_URL); // connect secret kept from the env file
  assert.notEqual(again.env.BETTER_AUTH_SECRET, env.BETTER_AUTH_SECRET); // rotated
  assert.equal(again.env.SENTRY_DSN, current.SENTRY_DSN); // not owned by a component: untouched

  const a = answers();
  a.components.analytics = { mode: 'skip' };
  const skipped = render(a, current);
  assert.equal(skipped.env.POSTHOG_KEY, undefined); // skipped component: its keys go
  assert.deepEqual(render(answers(), {}).missing, ['SMTP_URL', 'ANTHROPIC_API_KEY']);
  assert.deepEqual(
    render(answers(), {}, { secrets: { ...secrets, SMTP_URL: 'smtp://a$b@x' } }).invalid,
    ['SMTP_URL'],
  );
});

test('plan (dry run): key names only, no value, exact text', () => {
  const printed = [];
  const orig = { log: console.log, warn: console.warn, error: console.error };
  for (const k of Object.keys(orig)) console[k] = (...m) => printed.push(m.join(' '));
  try {
    const a = answers();
    const current = render(a, {}, { secrets }).env;
    a.components.analytics = { mode: 'install' };
    a.components.vault = { mode: 'install' };
    const out = render(a, { ...current, POSTHOG_KEY: 'phc_old' }, { rotate: ['S3_ACCESS_KEY_ID'] });
    const text = plan({ a, current, next: out.env, ...out, serverMiB: 3900 });
    assert.equal(
      text,
      `Plan for production: deploy@203.0.113.10, https://app.example.com, ghcr.io/mihailorama/orgfold v1.0.0
  components: core install, postgres install, s3 install, smtp connect, analytics install, llm connect, vault install, backups skip, ops skip, linear skip, dbhub skip, observability skip, solidtime skip, glpi skip, tawk skip, zulip skip, support skip, gate skip, openhands skip, bolt skip, hermes skip, paperclip skip, t3code skip, paseo skip, bb skip, orca skip, allure skip, reportportal skip, openseo skip, crm skip, wiki skip
  profiles: + analytics, + vault
  env keys: ~ S3_ACCESS_KEY_ID (generated), + UMAMI_PUBLIC_URL, + UMAMI_DB_PASSWORD (generated), + UMAMI_APP_SECRET (generated), + UMAMI_ADMIN_PASSWORD (generated), + ANALYTICS_ORIGINS, + VAULT_PUBLIC_URL, + VAULT_DB_PASSWORD (generated), + VAULT_DATABASE_URL, + SSO_VAULTWARDEN_SECRET (generated), + SSO_VAULTWARDEN_REDIRECT_URIS, ~ STACK_MODES, - POSTHOG_HOST, - POSTHOG_KEY
  RAM budget (mem_limit): 5.5 GiB of 3.8 GiB on the server
  NOTE: the limits add up to more than 90 % of the server. It starts, but under load or with
  more components later a bigger server is recommended: resize it at your provider (data stays),
  or run heavy components on a second server and connect them.`,
    );
    for (const value of [...out.generated.map((k) => out.env[k]), ...Object.values(secrets)]) {
      assert.ok(!text.includes(value) && !printed.join('\n').includes(value), 'a value leaked');
    }
  } finally {
    Object.assign(console, orig);
  }
  assert.deepEqual(printed, []);
});

test('plan sizes employee agent sessions separately from the business stack', () => {
  const a = { ...answers(), staffSizing: { seats: 10, peakSessions: 4 } };
  assert.deepEqual(validateAnswers(a), []);
  const out = render(a, {}, { secrets });
  const text = plan({ a, current: {}, next: out.env, ...out, serverMiB: 32768, serverVcpus: 4 });
  assert.match(text, /10 staff workspaces.*4 simultaneous sessions/);
  assert.match(text, /Separate session host.*23 GiB RAM.*4 vCPU/);
  assert.match(text, /Insufficient shared-host CPU headroom/);
  assert.match(text, /separate CPU session host.*provider APIs/);
  assert.match(text, /Size GPU inference separately/);
  assert.match(text, /Conservative planning estimate/);
  assert.equal(out.env.STAFF_AGENT_SEATS, undefined);

  a.staffSizing = { seats: 10, peakSessions: 15 };
  assert.deepEqual(validateAnswers(a), []);
  const multiple = plan({ a, current: {}, next: out.env, ...out });
  assert.match(multiple, /10 staff workspaces.*15 simultaneous sessions/);
  assert.match(multiple, /Separate session host.*23 GiB RAM.*15 vCPU/);
  assert.match(multiple, /sessions in the same workspace share its memory limit/);
  a.staffSizing.peakSessions = 4;

  const small = plan({ a, current: {}, next: out.env, ...out, serverMiB: 8192, serverVcpus: 16 });
  assert.match(small, /Insufficient shared-host RAM headroom/);
  assert.doesNotMatch(small, /Insufficient shared-host CPU headroom/);

  const current = {
    ...out.env,
    STAFF_AGENT_DOMAIN: 'agents.example.com',
    STAFF_AGENT_SEATS: JSON.stringify({
      seats: { first: { name: 'first' }, second: { name: 'second' } },
    }),
  };
  const previous = render(answers(), current);
  const existing = plan({ a: answers(), current, next: previous.env, ...previous });
  assert.match(existing, /2 staff workspaces.*2 simultaneous sessions/);
  assert.match(existing, /server CPU unknown/);
});

test('installation review describes the actual server, sign-in and services without exposing configuration', () => {
  const a = answers();
  a.product = { name: 'AIDAE Marketplace' };
  a.operators = 'owner@example.test';
  a.components.smtp = { mode: 'skip' };
  a.components.analytics = { mode: 'skip' };
  a.components.llm = { mode: 'skip' };
  const out = render(a);
  const review = installationReview({
    a,
    current: {},
    next: out.env,
    serverMiB: 8192,
  });
  assert.match(review, /^Review your Orgfold installation/);
  assert.match(review, /App name +AIDAE Marketplace/);
  assert.match(review, /Server +203\.0\.113\.10\n.*Web address +https:\/\/app\.example\.com/);
  assert.match(review, /Admin email +owner@example\.test/);
  assert.match(
    review,
    /Will be installed on this server\n.*Orgfold web app and background services/,
  );
  assert.match(review, /Database \(Postgres\)/);
  assert.match(review, /File storage \(S3\)/);
  assert.match(review, /First sign-in uses a one-time link in this terminal/);
  assert.match(review, /Team invitations become available after you connect email/);
  assert.match(review, /password sign-in after it verifies that your key works/);
  assert.doesNotMatch(review, /profiles:|env keys:|SMTP_URL|mem_limit|ghcr\.io|Not added yet/);
  for (const key of out.generated) assert.ok(!review.includes(out.env[key]), `${key} leaked`);

  const existing = render(answers(), {}, { secrets }).env;
  const update = answers();
  update.tls = 'internal';
  update.components.analytics = { mode: 'skip' };
  const changed = installationReview({
    a: update,
    current: existing,
    next: render(update, existing).env,
    dnsWarning: 'technical DNS details',
  });
  assert.match(changed, /Review Orgfold setup changes/);
  assert.match(changed, /Will use your existing services\n.*Mail \(SMTP\)/);
  assert.match(changed, /Will stop using these services\n.*Product analytics/);
  assert.match(changed, /provider will send sign-in codes and team invitations/);
  assert.match(changed, /Private certificate/);
  assert.match(changed, /private address needs name resolution or a tunnel/);
  assert.doesNotMatch(changed, /one-time link|technical DNS details/);
  for (const value of Object.values(secrets)) assert.ok(!changed.includes(value), 'a value leaked');
});

test('answers reject invalid staff sizing and allow zero seats for a base install', () => {
  const a = answers();
  for (const staffSizing of [
    null,
    { seats: 1.5, peakSessions: 1 },
    { seats: 0, peakSessions: 1 },
    { seats: 2, peakSessions: 0 },
    { seats: '2', peakSessions: 1 },
  ]) {
    assert.match(validateAnswers({ ...a, staffSizing }).join('\n'), /staffSizing/);
  }
  assert.deepEqual(validateAnswers({ ...a, staffSizing: { seats: 0, peakSessions: 0 } }), []);
});

test('fresh-server sizing probes the admin when the deploy user does not exist yet', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-sizing-admin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answersFile = join(dir, 'answers.json');
  const envFile = join(dir, 'absent.enc.env');
  writeFileSync(
    answersFile,
    JSON.stringify({ ...answers(), staffSizing: { seats: 10, peakSessions: 10 } }),
  );
  for (const name of ['sops', 'age-keygen']) {
    writeFileSync(join(dir, name), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  }
  writeFileSync(
    join(dir, 'ssh'),
    `#!/bin/sh
case "$1" in
  -G) printf 'hostname 127.0.0.1\\n'; exit 0 ;;
  -V) exit 0 ;;
esac
case " $* " in
  *' root@203.0.113.10 '*MemTotal*) printf '24576\\n8\\n'; exit 0 ;;
esac
exit 1
`,
    { mode: 0o700 },
  );
  const result = spawnSync(
    process.execPath,
    ['scripts/infra.mjs', 'plan', '--answers', answersFile],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        DEPLOY_ENV_FILE: envFile,
        DEPLOY_SSH_CONFIG: '',
        SOPS_AGE_RECIPIENTS: 'fixture',
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /24\.0 GiB on the server/);
  assert.match(result.stdout, /8 vCPU detected/);
  assert.match(result.stdout, /Insufficient shared-host CPU headroom/);
  assert.throws(() => readFileSync(envFile), { code: 'ENOENT' });
});

test('@apiKey follows the env names of config/ai-models.json', () => {
  const { providers } = JSON.parse(
    readFileSync(new URL('../config/ai-models.json', import.meta.url)),
  );
  const f = { key: '@apiKey', prompt: 'key', secret: true };
  for (const [id, p] of Object.entries(providers)) {
    if (p.kind === 'cli') continue;
    const keys = expandField(f, { AI_PROJECT_SUMMARY_PROVIDER: id }).map((x) => x.key);
    assert.deepEqual(keys, [p.baseUrlEnv, p.apiKeyEnv].filter(Boolean), id);
  }
  // A subscription asks for its login instead; llm-cli reads it from the file in its config.
  const login = (id) => expandField(f, { AI_PROJECT_SUMMARY_PROVIDER: id });
  assert.deepEqual(
    login('claude_cli').map((x) => [x.key, x.secret, x.login]),
    [['LLM_CLI_CLAUDE_TOKEN', true, 'claude']],
  );
  assert.deepEqual(
    login('codex_cli').map((x) => x.key),
    ['LLM_CLI_CODEX_AUTH'],
  );
  assert.deepEqual(login('gemini_cli'), []);
  const config = readFileSync(new URL('../infra/llm-cli/config.json', import.meta.url), 'utf8');
  for (const file of ['claude-1.token', 'codex-1.auth.json'])
    assert.ok(config.includes(file), file);
});

test('Grafana setup registers its native OAuth callback and rotates only on request', () => {
  const a = answers();
  a.components.observability = { mode: 'install' };
  assert.deepEqual(validateAnswers(a), []);
  const first = render(a, {}, { secrets }).env;
  assert.equal(first.GRAFANA_PUBLIC_URL, 'https://grafana.app.example.com');
  assert.equal(
    first.SSO_GRAFANA_REDIRECT_URIS,
    'https://grafana.app.example.com/login/generic_oauth',
  );
  assert.equal(first.OBSERVABILITY_OTLP_ENDPOINT, 'http://otel-collector:4318');
  assert.match(first.SSO_GRAFANA_SECRET, /^[0-9a-f]{64}$/);
  assert.equal(render(a, first).env.SSO_GRAFANA_SECRET, first.SSO_GRAFANA_SECRET);
  assert.notEqual(
    render(a, first, { rotate: ['SSO_GRAFANA_SECRET'] }).env.SSO_GRAFANA_SECRET,
    first.SSO_GRAFANA_SECRET,
  );
  a.components.observability = { mode: 'skip' };
  const off = render(a, first).env;
  assert.equal(off.SSO_GRAFANA_SECRET, undefined);
  assert.equal(off.GRAFANA_PUBLIC_URL, undefined);
});

test('Alertmanager destinations stay optional and follow the observability profile', () => {
  const a = answers();
  a.components.observability = { mode: 'install' };
  const first = render(a, {}, { secrets }).env;
  const receivers = {
    ALERTMANAGER_EMAIL_TO: 'on-call@example.com',
    ALERTMANAGER_WEBHOOK_URL: 'https://example.com/alerts',
    ALERTMANAGER_SLACK_URL: 'https://example.com/slack/incoming',
  };
  const installed = render(a, { ...first, ...receivers }).env;
  a.components.observability = { mode: 'skip' };
  const off = render(a, installed).env;
  for (const [key, value] of Object.entries(receivers)) {
    assert.equal(first[key], undefined);
    assert.equal(installed[key], value);
    assert.equal(off[key], undefined);
  }
});

test('Temporal UI setup wires the public console through the shared staff sign-in client', () => {
  const a = answers();
  a.components.ops = { mode: 'install' };
  assert.ok(validateAnswers(a).includes('components.ops: install needs gate install'));
  a.components.gate = { mode: 'install' };
  assert.deepEqual(validateAnswers(a), []);
  assert.match(
    validateAnswers({ ...a, tls: 'internal' }).join('\n'),
    /components\.ops: .*trusted HTTPS certificate/,
  );
  const first = render(a, {}, { secrets }).env;
  assert.equal(first.OPS_PUBLIC_URL, 'https://ops.app.example.com');
  assert.equal(
    first.SSO_OAUTH2_PROXY_REDIRECT_URIS,
    'https://auth.app.example.com/oauth2/callback',
  );
  assert.match(first.SSO_OAUTH2_PROXY_SECRET, /^[0-9a-f]{64}$/);
  const rerun = render(a, first, { secrets }).env;
  assert.equal(rerun.SSO_OAUTH2_PROXY_SECRET, first.SSO_OAUTH2_PROXY_SECRET);
  a.components.ops = { mode: 'skip' };
  const after = render(a, first, { secrets }).env;
  assert.equal(after.OPS_PUBLIC_URL, undefined);
  assert.equal(after.SSO_OAUTH2_PROXY_SECRET, first.SSO_OAUTH2_PROXY_SECRET);
});

test('ORGFOLD-142: a first model setup asks for the selected provider connection', () => {
  const component = catalog.find(({ id }) => id === 'llm');
  for (const [provider, expected] of [
    ['anthropic', ['ANTHROPIC_API_KEY']],
    ['claude_cli', ['LLM_CLI_CLAUDE_TOKEN']],
    ['vllm', ['VLLM_BASE_URL', 'VLLM_API_KEY']],
    ['ollama', ['OLLAMA_BASE_URL']],
  ]) {
    const answers = {};
    const connection = [];
    for (const field of connectionFields(component, answers)) {
      if (field.key === 'AI_PROJECT_SUMMARY_PROVIDER') answers[field.key] = provider;
      if (field.key !== 'AI_CONTOUR' && !field.key.startsWith('AI_PROJECT_SUMMARY_')) {
        connection.push(field.key);
      }
    }
    assert.deepEqual(connection, expected, provider);
  }
});

test('llm-cli always runs for the console sign-ins; a model set here runs the stack agent', () => {
  const env = render(answers(), {}, { secrets }).env;
  assert.equal(env.AI_STACK_PLAN_PROVIDER, 'anthropic');
  assert.equal(env.AI_STACK_PLAN_MODEL, 'claude-haiku-5-5');
  assert.ok(env.COMPOSE_PROFILES.split(',').includes('llm-cli'));
  assert.match(env.IMAGE_LLM_CLI, /^app-llm-cli:[0-9a-f]{12}$/);
  assert.match(env.LLM_CLI_TOKEN, /^[0-9a-f]{64}$/);

  const a = answers();
  a.components.llm.AI_PROJECT_SUMMARY_PROVIDER = 'claude_cli';
  a.operators = 'ops@example.com';
  assert.deepEqual(validateAnswers(a), []);
  const sub = render(a, {}, { secrets: { ...secrets, LLM_CLI_CLAUDE_TOKEN: 'local-dev-token' } });
  assert.deepEqual(sub.missing, []);
  assert.equal(sub.env.AI_STACK_PLAN_PROVIDER, 'claude_cli');
  assert.equal(sub.env.LLM_CLI_CLAUDE_TOKEN, 'local-dev-token');
  assert.equal(sub.env.OPERATOR_EMAILS, 'ops@example.com');
  // kept on a re-run; without a model here only the CLI's login and the agent's model go
  assert.equal(render(a, sub.env, {}).env.LLM_CLI_TOKEN, sub.env.LLM_CLI_TOKEN);
  a.components.llm = { mode: 'skip' };
  const off = render(a, sub.env, {}).env;
  for (const k of ['LLM_CLI_CLAUDE_TOKEN', 'AI_STACK_PLAN_MODEL', 'AI_PROJECT_SUMMARY_MODEL'])
    assert.equal(off[k], undefined, k);
  assert.equal(off.LLM_CLI_TOKEN, sub.env.LLM_CLI_TOKEN);
  assert.ok(off.COMPOSE_PROFILES.split(',').includes('llm-cli'));
  assert.equal(off.AI_CONTOUR, 'eu'); // the console's model needs a contour
  assert.deepEqual(validateAnswers({ ...a, operators: 'not-an-email' }), [
    'operators: e-mail addresses, comma-separated',
  ]);
});

test("bootstrap keeps every SSH port open: the client's, sshd -T, ListenAddress, ssh.socket", () => {
  const ports = (vars) => {
    const script = readFileSync(new URL('../deploy/setup/bootstrap.sh', import.meta.url), 'utf8');
    const head = Object.entries({ STEP: 'ports', ...vars })
      .map(([k, v]) => `${k}='${v}'`)
      .join('\n');
    return spawnSync('sh', ['-s'], { input: `${head}\n${script}`, encoding: 'utf8' }).stdout.trim();
  };
  const dump = 'port 22\nlistenaddress [::]:2200\nlistenaddress 0.0.0.0:22\npermitrootlogin no';
  const sock = 'Listen=[::]:2022 (Stream)';
  assert.equal(
    ports({ CLIENT_SSH_PORT: '2222', SSHD_DUMP: dump, SOCKET_LISTEN: sock }),
    '22 2022 2200 2222',
  );
  assert.equal(ports({ CLIENT_SSH_PORT: '2222', SSHD_DUMP: '', SOCKET_LISTEN: '' }), '2222');
  assert.equal(ports({ CLIENT_SSH_PORT: '', SSHD_DUMP: '', SOCKET_LISTEN: '' }), ''); // ufw stays off
});

const firewall = (vars = {}) =>
  spawnSync('sh', ['deploy/setup/bootstrap.sh'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      STEP: 'firewall',
      DEPLOY_PATH: '/opt/app',
      SSHD_DUMP: 'port 2222',
      SOCKET_LISTEN: 'Listen=[::]:2022 (Stream)',
      SS_LISTEN: 'tcp LISTEN 0 128 *:2222 *:*',
      DOCKER_PS: '',
      ...vars,
    },
  });

test('bootstrap accepts a fresh Ubuntu 24.04 server without extra public ports', () => {
  const result = firewall({
    SSHD_DUMP: 'port 22',
    SOCKET_LISTEN: 'Listen=[::]:22 (Stream)',
    SS_LISTEN: `udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*
udp UNCONN 0 0 127.0.0.54:53 0.0.0.0:*
udp UNCONN 0 0 127.0.0.1:323 0.0.0.0:*
udp UNCONN 0 0 [::1]:323 [::]:*
udp UNCONN 0 0 0.0.0.0%eth0:68 0.0.0.0:*
udp UNCONN 0 0 [fe80::1%eth0]:546 [::]:*
tcp LISTEN 0 4096 127.0.0.53%lo:53 0.0.0.0:*
tcp LISTEN 0 4096 127.0.0.54:53 0.0.0.0:*
tcp LISTEN 0 4096 0.0.0.0:22 0.0.0.0:*
tcp LISTEN 0 4096 [::]:22 [::]:*`,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '22/tcp 80/tcp 443/tcp 443/udp');
});

test('bootstrap ignores DHCP and link-local listeners but checks interface-bound services', () => {
  const SS_LISTEN = `udp UNCONN 0 0 0.0.0.0:68 0.0.0.0:*
udp UNCONN 0 0 [::]:546 [::]:*
tcp LISTEN 0 128 169.254.1.2%eth0:8080 0.0.0.0:*
tcp LISTEN 0 128 [febf::1%eth0]:8080 [::]:*`;
  const local = firewall({ SS_LISTEN });
  assert.equal(local.status, 0, local.stderr);
  const scoped = firewall({
    SS_LISTEN: `${SS_LISTEN}\ntcp LISTEN 0 128 0.0.0.0%eth0:68 0.0.0.0:*`,
  });
  assert.notEqual(scoped.status, 0);
  assert.match(scoped.stderr, /Needs approval: 68\/tcp/);
});

test('bootstrap stops before ufw unless every extra listener is approved by port and protocol', () => {
  const SS_LISTEN = `udp UNCONN 0 0 0.0.0.0:51820 0.0.0.0:*
udp UNCONN 0 0 [::]:51820 [::]:*
tcp LISTEN 0 128 [::]:8443 [::]:*`;
  for (const KEEP_PORTS of ['', '8443/tcp', '51820/tcp 8443/tcp']) {
    const stopped = firewall({ SS_LISTEN, KEEP_PORTS });
    assert.notEqual(stopped.status, 0);
    assert.equal(stopped.stdout, '');
    assert.match(stopped.stderr, /51820\/udp/);
    assert.match(stopped.stderr, /8443\/tcp/);
    assert.match(stopped.stderr, /KEEP_PORTS/);
  }
  const approved = { SS_LISTEN, KEEP_PORTS: '51820/udp 8443/tcp' };
  const result = firewall(approved);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), '2022/tcp 2222/tcp 80/tcp 443/tcp 443/udp 51820/udp 8443/tcp');
  assert.equal(firewall(approved).stdout, result.stdout);
  assert.notEqual(
    firewall({ ...approved, SS_LISTEN: `${SS_LISTEN}\nudp UNCONN 0 0 *:8443 *:*` }).status,
    0,
  );
});

test('bootstrap checks running containers even without a host socket and recognizes its own stack', () => {
  const DOCKER_PS = 'other-site|0.0.0.0:8443->443/tcp, [::]:8443->443/tcp|/opt/other';
  const stopped = firewall({ DOCKER_PS });
  assert.notEqual(stopped.status, 0);
  assert.match(stopped.stderr, /other-site.*8443/);
  assert.equal(firewall({ DOCKER_PS, KEEP_PORTS: '8443/tcp' }).status, 0);
  assert.notEqual(firewall({ DOCKER_PS: 'other-worker||' }).status, 0);
  const rerun = firewall({
    SS_LISTEN: `tcp LISTEN 0 128 [::]:2022 [::]:*
tcp LISTEN 0 128 *:80 *:*
tcp LISTEN 0 128 *:443 *:*
udp UNCONN 0 0 *:443 *:*
udp UNCONN 0 0 127.0.0.53%lo:53 0.0.0.0:*
tcp LISTEN 0 128 [::1]:5432 [::]:*`,
    DOCKER_PS: 'app-api-1|3000/tcp|/opt/app\napp-caddy-1|0.0.0.0:80->80/tcp|/opt/app',
  });
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(rerun.stdout.trim(), '2022/tcp 2222/tcp 80/tcp 443/tcp 443/udp');
});

test('bootstrap and the wizard validate keepPorts before changing the firewall', () => {
  const a = answers();
  a.server.keepPorts = '51820/udp 8443/tcp';
  assert.deepEqual(validateAnswers(a), []);
  const out = render(a);
  assert.match(installationReview({ a, current: {}, next: out.env }), /51820\/udp 8443\/tcp/);
  assert.match(plan({ a, current: {}, next: out.env, ...out }), /51820\/udp 8443\/tcp/);
  for (const bad of ['0/tcp', '65536/udp', '22', '1:2/tcp', '443/tcp\nany', '*', '123/sctp']) {
    a.server.keepPorts = bad;
    assert.match(validateAnswers(a).join('\n'), /keepPorts/);
    const invalid = firewall({ KEEP_PORTS: bad });
    assert.notEqual(invalid.status, 0);
    assert.match(invalid.stderr, /Invalid KEEP_PORTS/);
  }
  const stale = firewall({ KEEP_PORTS: '8888/tcp' });
  assert.notEqual(stale.status, 0);
  assert.match(stale.stderr, /No extra listener or publication for 8888\/tcp/);
  assert.notEqual(firewall({ SSHD_DUMP: '', SOCKET_LISTEN: '', KEEP_PORTS: '2222/tcp' }).status, 0);
});

test('a missing env file never mints new live secrets', () => {
  const at = { envExists: false, envFile: 'deploy/env/production.enc.env' };
  assert.equal(freshEnvError({ ...at, savedAnswers: false, serverHasEnv: false }), undefined); // first run
  assert.match(
    freshEnvError({ ...at, savedAnswers: true, serverHasEnv: false }),
    /answers exist.*Restore/s,
  );
  assert.match(
    freshEnvError({ ...at, savedAnswers: false, serverHasEnv: true }),
    /server already runs/,
  );
  assert.equal(
    freshEnvError({ ...at, envExists: true, savedAnswers: true, serverHasEnv: true }),
    undefined,
  );
});

test('--rotate only what the server re-applies', () => {
  assert.deepEqual(rotateErrors(['BETTER_AUTH_SECRET', 'DATABASE_URL', 'VAULT_DB_PASSWORD']), []);
  const errors = rotateErrors([
    'POSTGRES_PASSWORD',
    'UMAMI_ADMIN_PASSWORD',
    'WEBHOOK_ENCRYPTION_KEYS',
  ]);
  assert.equal(errors.length, 3);
  assert.match(errors[0], /--rotate POSTGRES_PASSWORD: nothing re-applies it/);
});

test('an absent flag has no value: verify without --org bills no organization', () => {
  assert.equal(option(['demo', 'verify'], '--org'), undefined);
  assert.equal(option(['verify', '--org', 'org_1'], '--org'), 'org_1');
});

test('ORGFOLD-98: an explicit environment must match saved answers', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-environment-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answersFile = join(dir, 'staging.answers.json');
  writeFileSync(answersFile, JSON.stringify(answers()));

  for (const args of [['plan', 'staging'], ['staging'], ['verify', 'staging']]) {
    const result = spawnSync(
      process.execPath,
      ['scripts/infra.mjs', ...args, '--answers', answersFile, '--yes'],
      { encoding: 'utf8', env: { ...process.env, PATH: dir } },
    );
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, /the answers file does not match the selected environment staging/);
  }
});

test('ORGFOLD-99: installer streams the tawk.to probe to the installed API', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-tawk-verify-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answersFile = join(dir, 'answers.json');
  const envFile = join(dir, 'fixture.env');
  const probeFile = join(dir, 'probe');
  const a = answers();
  a.components.tawk = { mode: 'connect' };
  writeFileSync(answersFile, JSON.stringify(a));
  writeFileSync(envFile, 'DEPLOY_HOST=fixture\nDEPLOY_PATH=/opt/fixture\n');
  writeFileSync(join(dir, 'sops'), '#!/bin/sh\ncat "$DEPLOY_ENV_FILE"\n', { mode: 0o700 });
  writeFileSync(join(dir, 'age-keygen'), '#!/bin/sh\nexit 0\n', { mode: 0o700 });
  writeFileSync(
    join(dir, 'ssh'),
    `#!/bin/sh
for arg do command=$arg; done
case "$command" in
  *'api sh -ec'*'node --input-type=module-typescript'*) cat > "$TAWK_TEST_PROBE_FILE" ;;
esac
`,
    { mode: 0o700 },
  );
  const result = spawnSync(
    process.execPath,
    ['scripts/infra.mjs', 'verify', '--answers', answersFile],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        DEPLOY_ENV_FILE: envFile,
        SOPS_AGE_RECIPIENTS: 'fixture',
        TAWK_TEST_PROBE_FILE: probeFile,
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    readFileSync(probeFile, 'utf8'),
    readFileSync('apps/api/src/tawk-selfcheck.ts', 'utf8'),
  );
});

test('ORGFOLD-166: setup installs Chatwoot and keeps credentials scoped to one desk', () => {
  const support = catalog.find((c) => c.id === 'support');
  assert.equal(support.group, 'base');
  assert.equal(support.plan, false);
  assert.equal(support.modes[0], 'skip');
  assert.equal(spawnSync('sh', ['-n', '-c', support.verify]).status, 0);
  // A healthy desk that refuses the agent token must fail the check.
  const verify = (tokenStatus) =>
    spawnSync(
      'sh',
      [
        '-c',
        `docker() { case "$*" in *worker*) return ${tokenStatus};; esac; }; ${support.verify}`,
      ],
      { encoding: 'utf8' },
    );
  assert.equal(verify(0).status, 0);
  assert.equal(verify(1).status, 1);
  assert.match(verify(1).stdout, /CHATWOOT_API_TOKEN/);
  const a = answers();
  a.components.support = { mode: 'install' };
  assert.deepEqual(validateAnswers(a), []);
  const first = render(a, {}, { secrets });
  assert.deepEqual(first.missing, []);
  const { env } = first;
  assert.match(env.COMPOSE_PROFILES, /\bsupport\b/);
  assert.equal(env.CHATWOOT_URL, 'http://chatwoot:3000');
  assert.equal(env.CHATWOOT_PUBLIC_URL, 'https://support.app.example.com');
  const ported = render(a, { HTTPS_PORT: '8443' }, { secrets }).env;
  assert.equal(ported.CHATWOOT_PUBLIC_URL, 'https://support.app.example.com:8443');
  assert.match(env.CHATWOOT_DB_PASSWORD, /^[a-f0-9]{48}$/);
  assert.match(env.CHATWOOT_SECRET_KEY_BASE, /^[a-f0-9]{128}$/);
  assert.deepEqual(render(a, env, { previous: a }).env, env);
  const tokens = { CHATWOOT_WEBHOOK_SECRET: 'local-dev-hook', CHATWOOT_API_TOKEN: 'local-dev-bot' };
  const { CHATWOOT_WEBHOOK_SECRET } = tokens;
  assert.deepEqual(render(a, env, { secrets: { CHATWOOT_WEBHOOK_SECRET } }).missing, [
    'CHATWOOT_API_TOKEN',
  ]);
  const wired = render(a, env, { secrets: tokens });
  const text = plan({ a, current: env, next: wired.env, ...wired });
  for (const key of ['CHATWOOT_DB_PASSWORD', 'CHATWOOT_SECRET_KEY_BASE', ...Object.keys(tokens)]) {
    assert.ok(!text.includes(wired.env[key]));
    a.components.support[key] = wired.env[key];
    assert.match(validateAnswers(a).join(' '), /secret, never in answers/);
    delete a.components.support[key];
  }
  const skipped = render(answers(), wired.env).env;
  assert.equal(skipped.CHATWOOT_API_TOKEN, undefined);
  assert.equal(skipped.SUPPORT_ORIGINS, undefined);
  assert.equal(render(a, skipped).env.CHATWOOT_SECRET_KEY_BASE, env.CHATWOOT_SECRET_KEY_BASE);
  a.components.postgres.mode = 'connect';
  assert.match(validateAnswers(a).join(' '), /support: install needs postgres install/);
  a.components.postgres.mode = 'install';
  a.components.support = { mode: 'connect', CHATWOOT_PUBLIC_URL: 'https://desk.example.com/' };
  assert.deepEqual(validateAnswers(a), []);
  assert.deepEqual(render(a, wired.env).missing.sort(), Object.keys(tokens).sort());
  const connected = render(a, wired.env, { secrets: tokens }).env;
  assert.equal(connected.CHATWOOT_LEGACY_ORIGIN, env.CHATWOOT_PUBLIC_URL);
  assert.equal(
    render(a, skipped, { secrets: tokens }).env.CHATWOOT_LEGACY_ORIGIN,
    env.CHATWOOT_PUBLIC_URL,
  );
  const upgraded = render(
    a,
    { CHATWOOT_PUBLIC_URL: 'https://old.example.com/' },
    { secrets: tokens },
  );
  assert.equal(upgraded.env.CHATWOOT_LEGACY_ORIGIN, 'https://old.example.com');
  assert.doesNotMatch(connected.COMPOSE_PROFILES, /support/);
  assert.equal(connected.CHATWOOT_URL, 'https://desk.example.com');
  assert.equal(connected.SUPPORT_ORIGINS, connected.CHATWOOT_URL);
  assert.equal(connected.VITE_CHATWOOT_BASE_URL, connected.CHATWOOT_URL);
  assert.deepEqual(render(a, connected).env, connected);
  a.components.support.CHATWOOT_PUBLIC_URL = 'https://other.example.com';
  assert.deepEqual(render(a, connected).missing.sort(), Object.keys(tokens).sort());
  a.components.support.CHATWOOT_PUBLIC_URL = 'https://user@other.example.com';
  assert.match(validateAnswers(a).join(' '), /CHATWOOT_PUBLIC_URL/);
});

test('installed Chatwoot keeps its own origins across domain changes and reconnects', () => {
  const a = answers();
  a.components.support = { mode: 'install' };
  const first = render(a).env;
  // Upgrade from setup before origin history was recorded.
  delete first.CHATWOOT_INSTALL_ORIGINS;
  a.domain = 'next.example.com';
  const next = render(a, first).env;
  const origins = [first.CHATWOOT_PUBLIC_URL, next.CHATWOOT_PUBLIC_URL];
  assert.equal(next.CHATWOOT_INSTALL_ORIGINS, origins.join(','));
  const skipped = render(answers(), next).env;
  a.components.support = { mode: 'connect', CHATWOOT_PUBLIC_URL: 'https://other.example.com' };
  const remote = render(a, skipped).env;
  a.components.support = { mode: 'install' };
  a.domain = 'latest.example.com';
  const latest = render(a, remote).env;
  assert.equal(latest.CHATWOOT_INSTALL_ORIGINS, [...origins, latest.CHATWOOT_PUBLIC_URL].join(','));
  assert.equal(latest.SUPPORT_ORIGINS, latest.CHATWOOT_PUBLIC_URL);
});

test('ORGFOLD-166: Rails and Sidekiq share storage, signed hooks reach the API and replies use the public URL', () => {
  const a = answers();
  a.components.support = { mode: 'install' };
  const current = {
    CHATWOOT_ALLOW_PRIVATE_NETWORK: 'true',
    CHATWOOT_API_TOKEN: 'local-dev-agent',
    CHATWOOT_WEBHOOK_SECRET: 'local-dev-webhook',
    CHATWOOT_HMAC_TOKEN: 'local-dev-widget',
    PLANE_API_TOKEN: 'local-dev-tracker',
    PLANE_PROJECT_ID: 'project',
    PLANE_WEBHOOK_SECRET: 'local-dev-plane',
    GITHUB_WEBHOOK_SECRET: 'local-dev-github',
  };
  const { env } = render(a, current, { secrets });
  const { services } = JSON.parse(
    execFileSync(
      'docker',
      ['compose', '-f', 'compose.prod.yaml', '--profile', 'support', 'config', '--format', 'json'],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          ...env,
          IMAGE_API: 'fixture',
          IMAGE_WEB: 'fixture',
          IMAGE_WORKER: 'fixture',
        },
      },
    ),
  );
  const db = services['chatwoot-db'];
  assert.equal(db.environment.DB_NAME, 'chatwoot');
  assert.equal(db.environment.DB_PASSWORD, env.CHATWOOT_DB_PASSWORD);
  const prepare = services['chatwoot-prepare'];
  assert.equal(prepare.depends_on['chatwoot-db'].condition, 'service_completed_successfully');
  assert.equal(prepare.depends_on['chatwoot-storage'].condition, 'service_completed_successfully');
  assert.equal(services['chatwoot-storage'].environment.S3_BUCKET, 'chatwoot');
  assert.equal(services['chatwoot-storage'].environment.DATABASE_URL, '');
  assert.equal(prepare.command.at(-1), 'db:chatwoot_prepare');
  for (const name of ['chatwoot', 'chatwoot-sidekiq']) {
    const service = services[name];
    assert.equal(
      service.depends_on['chatwoot-prepare'].condition,
      'service_completed_successfully',
    );
    assert.match(service.image, /^chatwoot\/chatwoot:v[\d.]+-ce@sha256:[a-f0-9]{64}$/);
    assert.equal(service.image, prepare.image);
    assert.equal(service.environment.POSTGRES_USERNAME, 'chatwoot');
    assert.equal(service.environment.POSTGRES_PASSWORD, db.environment.DB_PASSWORD);
    assert.equal(service.environment.REDIS_URL, 'redis://redis:6379/2');
    assert.equal(service.environment.STORAGE_BUCKET_NAME, 'chatwoot');
    assert.equal(service.environment.SAFE_FETCH_ALLOW_PRIVATE_NETWORK, 'true');
    assert.equal(service.environment.STORAGE_ENDPOINT, env.S3_ENDPOINT);
    assert.equal(service.environment.STORAGE_SECRET_ACCESS_KEY, env.S3_SECRET_ACCESS_KEY);
    assert.equal(service.volumes[0].target, '/app/config/initializers/storage_proxy.rb');
    assert.equal(service.volumes[0].read_only, true);
    assert.equal(service.environment.FRONTEND_URL, env.CHATWOOT_PUBLIC_URL);
    assert.equal(service.ports, undefined);
  }
  for (const key of [
    'CHATWOOT_WEBHOOK_SECRET',
    'CHATWOOT_HMAC_TOKEN',
    'PLANE_WEBHOOK_SECRET',
    'PLANE_PROJECT_ID',
    'GITHUB_WEBHOOK_SECRET',
  ])
    assert.equal(services.api.environment[key], current[key]);
  assert.equal(services.api.environment.CHATWOOT_API_TOKEN, undefined);
  for (const key of ['CHATWOOT_API_TOKEN', 'PLANE_API_TOKEN', 'PLANE_PROJECT_ID'])
    assert.equal(services.worker.environment[key], current[key]);
  assert.equal(services.worker.environment.CHATWOOT_URL, 'http://chatwoot:3000');
  assert.equal(services.worker.environment.CHATWOOT_PUBLIC_URL, env.CHATWOOT_PUBLIC_URL);
  for (const service of [services.api, services.worker]) {
    assert.equal(service.environment.CHATWOOT_LEGACY_ORIGIN, env.CHATWOOT_PUBLIC_URL);
    assert.equal(service.environment.CHATWOOT_INSTALL_ORIGINS, env.CHATWOOT_PUBLIC_URL);
    assert.equal(service.environment.STACK_MODES, env.STACK_MODES);
  }
  assert.equal(services.caddy.environment.CHATWOOT_PUBLIC_URL, env.CHATWOOT_PUBLIC_URL);
  assert.equal(services.web.environment.SUPPORT_ORIGINS, env.CHATWOOT_PUBLIC_URL);
});

test('ORGFOLD-86: the wizard connects off-site S3 and preserves the repository key', () => {
  const a = answers();
  const component = catalog.find((c) => c.id === 'backups');
  assert.equal(component.group, 'base');
  assert.equal(component.plan, false);
  assert.equal(render(a).env.COMPOSE_FILE, undefined);
  a.components.backups = { ...backups };
  assert.deepEqual(validateAnswers(a), []);
  assert.deepEqual(render(a, {}, { secrets }).missing, Object.keys(backupKeys));
  const out = render(a, {}, { secrets: { ...secrets, ...backupKeys } });
  const { env } = out;
  assert.deepEqual(out.invalid, []);
  assert.deepEqual(out.missing, []);
  assert.match(env.STACK_MODES, /backups:connect/);
  assert.equal(env.COMPOSE_FILE, 'compose.yaml:compose.backup.yaml');
  assert.equal(env.BACKUP_S3_LOCAL, '0');
  assert.equal(env.BACKUP_S3_CA_FILE, '/etc/ssl/certs/ca-certificates.crt');
  assert.equal(env.BACKUP_S3_HTTPS_PORT, '443');
  assert.equal(env.BACKUP_S3_URI_STYLE, 'path');
  assert.match(env.BACKUP_ENCRYPTION_PASSPHRASE, /^[a-f0-9]{64}$/);
  for (const key of ['S3_ENDPOINT', 'S3_REGION', 'S3_ACCESS_KEY_ID', 'S3_SECRET_ACCESS_KEY'])
    assert.equal(env[`BACKUP_APP_${key}`], env[key]);
  const text = plan({ a, current: {}, next: env, ...out });
  assert.match(text, /RAM budget \(mem_limit\): 4\.7 GiB/);
  for (const key of [
    ...Object.keys(backupKeys),
    'BACKUP_ENCRYPTION_PASSPHRASE',
    'BACKUP_APP_S3_SECRET_ACCESS_KEY',
  ]) {
    assert.ok(!text.includes(env[key]));
    a.components.backups[key] = env[key];
    assert.ok(validateAnswers(a).some((error) => error.includes(key) && error.includes('secret')));
    delete a.components.backups[key];
  }
  const repeated = render(a, env, { previous: a });
  assert.ok(Object.entries(env).every(([key, value]) => repeated.env[key] === value));
  assert.deepEqual(render(a, { ...env, BACKUP_ENCRYPTION_PASSPHRASE: '' }).invalid, [
    'BACKUP_ENCRYPTION_PASSPHRASE',
  ]);
  const custom = render(a, { ...env, COMPOSE_FILE: 'compose.yaml:custom.yaml' }).env;
  assert.equal(custom.COMPOSE_FILE, 'compose.yaml:compose.backup.yaml:custom.yaml');
  assert.equal(render(answers(), custom).env.COMPOSE_FILE, 'compose.yaml:custom.yaml');
  const skipped = render(answers(), env, { previous: a }).env;
  assert.equal(skipped.COMPOSE_FILE, undefined);
  assert.equal(skipped.BACKUP_S3_SECRET_ACCESS_KEY, undefined);
  const again = render(a, skipped, { previous: answers(), secrets: backupKeys }).env;
  assert.equal(again.BACKUP_ENCRYPTION_PASSPHRASE, env.BACKUP_ENCRYPTION_PASSPHRASE);
  a.components.backups.BACKUP_S3_ENDPOINT = 'different.example.com';
  assert.deepEqual(render(a, env).missing, Object.keys(backupKeys));
  a.components.backups.BACKUP_S3_ENDPOINT = 'https://storage.example.com/path';
  a.components.backups.BACKUP_S3_URI_STYLE = 'invalid';
  a.components.postgres.mode = 'connect';
  const errors = validateAnswers(a).join('\n');
  assert.match(errors, /backups: connect needs postgres install/);
  assert.match(errors, /BACKUP_S3_ENDPOINT/);
  assert.match(errors, /BACKUP_S3_URI_STYLE/);
});

test('ORGFOLD-86: production Compose uses separate repository and application buckets', () => {
  const a = answers();
  a.components.support = { mode: 'install' };
  a.components.backups = { ...backups, BACKUP_S3_URI_STYLE: 'host' };
  a.components.s3 = {
    mode: 'connect',
    S3_ENDPOINT: '',
    S3_REGION: 'eu-west-1',
    S3_BUCKET: 'custom-files',
  };
  const { env } = render(
    a,
    { AI_CONTENT_BUCKET: 'custom-ai', CHATWOOT_STORAGE_BUCKET: 'custom-desk' },
    {
      secrets: {
        ...secrets,
        ...backupKeys,
        S3_ACCESS_KEY_ID: 'local-dev-source-id',
        S3_SECRET_ACCESS_KEY: 'local-dev-source-key',
      },
    },
  );
  const { services } = JSON.parse(
    execFileSync(
      'docker',
      [
        'compose',
        '-f',
        'compose.prod.yaml',
        '-f',
        'compose.backup.yaml',
        'config',
        '--format',
        'json',
      ],
      {
        encoding: 'utf8',
        env: {
          PATH: process.env.PATH,
          ...env,
          IMAGE_API: 'fixture',
          IMAGE_WEB: 'fixture',
          IMAGE_WORKER: 'fixture',
        },
      },
    ),
  );
  assert.equal(services.api.environment.STACK_BACKUPS_ENABLED, '1');
  assert.equal(services.postgres.environment.PGBACKREST_REPO1_S3_BUCKET, backups.BACKUP_S3_BUCKET);
  const sidecar = services.backup.environment;
  assert.equal(sidecar.PGBACKREST_REPO1_S3_KEY, backupKeys.BACKUP_S3_ACCESS_KEY_ID);
  assert.equal(sidecar.PGBACKREST_REPO1_S3_URI_STYLE, 'host');
  assert.equal(sidecar.BACKUP_S3_LOCAL, '0');
  assert.equal(sidecar.BACKUP_APP_S3_ENDPOINT, 'https://s3.eu-west-1.amazonaws.com');
  assert.equal(sidecar.BACKUP_APP_S3_ACCESS_KEY_ID, 'local-dev-source-id');
  assert.match(sidecar.BACKUP_APP_BUCKETS, /^custom-files custom-ai /);
  assert.match(sidecar.BACKUP_APP_BUCKETS, / custom-desk /);
  assert.equal(services.chatwoot.environment.STORAGE_BUCKET_NAME, 'custom-desk');
  assert.equal(services['chatwoot-storage'].environment.S3_BUCKET, 'custom-desk');
  assert.equal(services.chatwoot.environment.STORAGE_ENDPOINT, sidecar.BACKUP_APP_S3_ENDPOINT);
  const crypt = spawnSync(
    'sh',
    [
      '-c',
      `
    . ./infra/backup/bin/lib.sh
    rclone() { [ "$*" = "obscure -" ] || exit 1; cat; }
    rclone_env
    test "$RCLONE_CONFIG_VAULT_PASSWORD" = "$PGBACKREST_REPO1_CIPHER_PASS"
    test "$RCLONE_CONFIG_VAULT_PASSWORD2" = "salt:$PGBACKREST_REPO1_CIPHER_PASS"
  `,
    ],
    { env: sidecar },
  );
  assert.equal(crypt.status, 0);
  assert.equal(crypt.stdout.length + crypt.stderr.length, 0);
});

test('ORGFOLD-98: setup preserves the manually managed backup overlay', () => {
  const configured = {
    COMPOSE_FILE: 'compose.yaml:compose.backup.yaml',
    BACKUP_S3_BUCKET: 'backup-fixture',
    BACKUP_ENCRYPTION_PASSPHRASE: 'fixture-password',
  };
  const { env } = render(answers(), configured, { secrets });
  for (const [key, value] of Object.entries(configured)) assert.equal(env[key], value);
});

test('ORGFOLD-98: maintenance uses only the configured SSH target and backup sidecar', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-backup-cli-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const envFile = join(dir, 'fixture.env');
  const sshLog = join(dir, 'ssh.log');
  const dockerLog = join(dir, 'docker.log');
  writeFileSync(join(dir, 'sops'), '#!/bin/sh\ncat "$DEPLOY_ENV_FILE"\n', { mode: 0o700 });
  writeFileSync(
    join(dir, 'ssh'),
    '#!/bin/sh\n[ "$1" = -V ] && exit 0\nprintf "%s\\n" "$@" > "$BACKUP_SSH_LOG"\nexit "$BACKUP_SSH_STATUS"\n',
    { mode: 0o700 },
  );
  writeFileSync(
    join(dir, 'docker'),
    `#!/bin/sh
if [ -n "$COMPOSE_FILE$COMPOSE_ENV_FILES$COMPOSE_PROJECT_NAME" ]; then exit 1; fi
case "$*" in
  *' printenv '*) echo 1 ;;
  *) printf "%s\\n" "$PWD" "$*" > "$BACKUP_DOCKER_LOG" ;;
esac
`,
    { mode: 0o700 },
  );
  const run = (command, status = '0', overrides = {}) =>
    spawnSync(process.execPath, ['scripts/infra.mjs', command, 'fixture'], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        DEPLOY_ENV_FILE: envFile,
        BACKUP_SSH_LOG: sshLog,
        BACKUP_SSH_STATUS: status,
        BACKUP_DOCKER_LOG: dockerLog,
        ...overrides,
      },
    });
  const destination =
    'DEPLOY_HOST=deploy@fixture\nDEPLOY_PATH=/opt/my stack\nCOMPOSE_PROJECT_NAME=ops-fixture\n';
  const missing = run('backup', '0', { DEPLOY_HOST: 'local' });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /not found: use this installation's encrypted environment/);
  assert.throws(() => readFileSync(sshLog), { code: 'ENOENT' });
  writeFileSync(envFile, destination);
  const unconfigured = run('backup');
  assert.equal(unconfigured.status, 1);
  assert.match(unconfigured.stderr, /configure the backup overlay/);
  assert.throws(() => readFileSync(sshLog), { code: 'ENOENT' });
  writeFileSync(envFile, `${destination}COMPOSE_FILE=compose.yaml:compose.backup.yaml\n`);
  const backup = run('backup');
  assert.equal(backup.status, 0, backup.stderr);
  const remote = readFileSync(sshLog, 'utf8');
  assert.match(remote, /deploy@fixture\ncd '\/opt\/my stack' && flock -n -E 5 \.deploy\.lock/);
  assert.match(remote, /printenv STACK_BACKUP_OPERATIONS/);
  assert.match(
    remote,
    /backup\.sh full && docker compose --env-file \.env --project-name .* exec -T backup \/backup\/bin\/objects\.sh backup/,
  );
  const locked = run('verify-backup', '5', {
    DEPLOY_HOST: 'deploy@staging',
    DEPLOY_PATH: '/opt/staging',
  });
  assert.equal(locked.status, 1);
  assert.match(locked.stderr, /another operation holds the installation lock/);
  const check = readFileSync(sshLog, 'utf8');
  assert.match(check, /deploy@staging\ncd '\/opt\/staging'/);
  assert.match(check, /backup \/backup\/bin\/restore-check\.sh/);
  assert.doesNotMatch(check, /\/backup\/bin\/restore\.sh/);
  writeFileSync(
    envFile,
    'DEPLOY_HOST=deploy@fixture\nCOMPOSE_PROJECT_NAME=ops-fixture\nCOMPOSE_FILE=compose.yaml:compose.backup.yaml\n',
  );
  const defaultPath = run('verify-backup');
  assert.equal(defaultPath.status, 0, defaultPath.stderr);
  const defaultRemote = readFileSync(sshLog, 'utf8');
  assert.match(defaultRemote, /cd '\/opt\/ops-fixture'/);
  const local = run('verify-backup', '0', {
    DEPLOY_HOST: 'local',
    DEPLOY_PATH: dir,
    COMPOSE_FILE: 'unrelated.yaml',
    COMPOSE_ENV_FILES: 'unrelated.env',
    COMPOSE_PROJECT_NAME: 'local-fixture',
  });
  assert.equal(local.status, 0, local.stderr);
  assert.equal(readFileSync(sshLog, 'utf8'), defaultRemote);
  assert.equal(
    readFileSync(dockerLog, 'utf8'),
    `${dir}\ncompose --env-file .env --project-name local-fixture exec -T backup /backup/bin/restore-check.sh\n`,
  );
});

test('ORGFOLD-98: an init-wiki dry run never reads owner credentials or invokes SSH', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-wiki-dry-run-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const answersFile = join(dir, 'answers.json');
  const envFile = join(dir, 'fixture.env');
  const sshLog = join(dir, 'ssh-called');
  writeFileSync(answersFile, '{"env":"fixture","components":{"wiki":{"mode":"install"}}}');
  writeFileSync(envFile, 'DEPLOY_HOST=wiki-fixture\nDEPLOY_PATH=/fixture\n');
  writeFileSync(join(dir, 'sops'), '#!/bin/sh\ncat "$DEPLOY_ENV_FILE"\n', { mode: 0o700 });
  writeFileSync(join(dir, 'ssh'), '#!/bin/sh\n: > "$WIKI_TEST_SSH_LOG"\n', { mode: 0o700 });
  const result = spawnSync(
    process.execPath,
    ['scripts/infra.mjs', 'init-wiki', '--answers', answersFile, '--dry-run'],
    {
      encoding: 'utf8',
      input: '{"password":"fixture-not-for-output"}',
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        DEPLOY_ENV_FILE: envFile,
        WIKI_TEST_SSH_LOG: sshLog,
        SOPS_AGE_RECIPIENTS: 'fixture',
      },
    },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /init-wiki cannot be run with --dry-run/);
  assert.doesNotMatch(result.stdout + result.stderr, /fixture-not-for-output/);
  assert.throws(() => readFileSync(sshLog), { code: 'ENOENT' });
});

test('the subcommand counts wherever it stands: a misplaced plan stays a dry run', () => {
  const none = { only: undefined, planId: undefined };
  assert.deepEqual(command(['staging', 'plan']), { cmd: 'plan', ...none, words: ['staging'] });
  assert.deepEqual(command(['plan', 'staging']), { cmd: 'plan', ...none, words: ['staging'] });
  assert.deepEqual(command(['staging', 'add', 'vault']), {
    cmd: 'add',
    only: 'vault',
    planId: undefined,
    words: ['staging'],
  });
  assert.deepEqual(command(['add', 'vault']), {
    cmd: 'add',
    only: 'vault',
    planId: undefined,
    words: [],
  });
  assert.deepEqual(command(['apply', 'p1', 'staging']), {
    cmd: 'apply',
    only: undefined,
    planId: 'p1',
    words: ['staging'],
  });
  assert.deepEqual(command(['init-wiki', 'staging']), {
    cmd: 'init-wiki',
    ...none,
    words: ['staging'],
  });
  assert.deepEqual(command(['staging']), { cmd: 'setup', ...none, words: ['staging'] });
});

test('a plan from the Stack page runs only approved, for the same stack, catalog actions', () => {
  const modes = 'core:install,crm:skip';
  const plan = (o) => ({
    status: 'approved',
    stackVersion: modes,
    actions: [{ component: 'crm', mode: 'install' }],
    ...o,
  });
  assert.deepEqual(checkPlan(plan(), modes), { crm: 'install' });
  assert.match(checkPlan(plan({ status: 'ready' }), modes), /approve it on the Stack page/);
  assert.match(checkPlan(plan({ status: 'applied' }), modes), /ran already/);
  assert.match(checkPlan(plan(), 'core:install,crm:connect'), /stack changed/);
  // An apply that failed after writing the env: the same plan resumes.
  assert.deepEqual(checkPlan(plan(), 'crm:install,core:install'), { crm: 'install' });
  for (const action of [
    { component: 'core', mode: 'skip' },
    { component: 'postgres', mode: 'connect' }, // the base changes only through infra itself
    { component: 'langfuse', mode: 'install' }, // not available yet
    { component: 'smtp', mode: 'skip' }, // base changes require infra
    { component: 'nope', mode: 'install' },
  ]) {
    assert.match(checkPlan(plan({ actions: [action] }), modes), /outside the catalog/);
  }
  assert.match(checkPlan(plan({ actions: [] }), modes), /no actions/);
});

test("values from the Stack page's connect card: secrets stay out of the answers", () => {
  const a = answers();
  a.components.crm = { mode: 'connect', TWENTY_API_URL: 'https://old.example.com' };
  const secrets = {};
  const entered = {
    crm: { TWENTY_API_URL: 'https://crm.example.com', TWENTY_API_KEY: 'local-dev-key' },
    analytics: { POSTHOG_KEY: 'phc_x' }, // not connected by this plan: ignored
  };
  takeEntered(a, secrets, entered, ['crm']);
  assert.equal(a.components.crm.TWENTY_API_URL, 'https://crm.example.com');
  assert.equal(a.components.crm.TWENTY_API_KEY, undefined);
  assert.deepEqual(secrets, { TWENTY_API_KEY: 'local-dev-key' });
  assert.deepEqual(validateAnswers(a), []);
  const passed = { TWENTY_API_KEY: 'from-env' };
  assert.throws(() => takeEntered(a, passed, entered, ['crm']), /differs from the approved value/);
  assert.equal(passed.TWENTY_API_KEY, 'from-env');
});

test('the receipt lists what is installed with addresses, then connected and skipped', () => {
  const a = answers();
  const env = render(a, {}, {}).env;
  const text = summary(a, env, 'v1.0.0');
  assert.match(
    text,
    /^Installed on the server:\n {2}core .*: https:\/\/app\.example\.com \(v1\.0\.0\)/,
  );
  assert.match(text, /\n {2}s3 .*: https:\/\/s3\.app\.example\.com/);
  for (const c of catalog.filter((c) => c.available !== false))
    assert.ok(text.includes(`  ${c.id} `), c.id);
  // What setup left out is listed with the command that adds it later.
  assert.match(text, /\nNot added yet \(pnpm run infra -- add <component>\):\n(.*\n)* {2}vault /);
});

test('a re-run with nothing changed renders the same env, key order included', () => {
  const first = render(answers(), {}, { secrets }).env;
  const again = render(answers(), first, { secrets }).env;
  assert.deepEqual(Object.entries(again), Object.entries(first));
});

test('a hand-set APP_NAME stays until the answers name the product', () => {
  const a = answers();
  assert.equal(render(a, { APP_NAME: 'Acme' }).env.APP_NAME, 'Acme');
  a.product = { name: 'Orbit' };
  assert.equal(render(a, { APP_NAME: 'Acme' }).env.APP_NAME, 'Orbit');
});

test('ORGFOLD-98: deployment branding uses the configured public storage origin', () => {
  const a = answers();
  const logo = 'https://s3.app.example.com/branding/logo.png';
  assert.equal(render(a, { APP_LOGO_URL: logo }, { secrets }).env.APP_LOGO_URL, logo);
  a.product = { name: 'Orbit', logoUrl: '' };
  assert.equal(render(a, { APP_LOGO_URL: logo }, { secrets }).env.APP_LOGO_URL, undefined);
  a.product.logoUrl = logo;
  assert.equal(render(a, {}, { secrets }).env.APP_LOGO_URL, logo);
  for (const invalid of [
    'http://s3.app.example.com/logo.png',
    'https://other.example.com/logo.png',
    'https://user:pass@s3.app.example.com/logo.png',
    `${logo}?signature=secret`,
  ]) {
    a.product.logoUrl = invalid;
    assert.ok(render(a, {}, { secrets }).invalid.includes('APP_LOGO_URL'));
  }
  const connected = {
    mode: 'connect',
    S3_ENDPOINT: 'https://app.example.com/s3',
    S3_PUBLIC_ENDPOINT: 'https://app.example.com/s3',
  };
  a.product.logoUrl = 'https://app.example.com/s3/logo.png';
  a.components.s3 = connected;
  assert.ok(render(a, {}, { secrets }).invalid.includes('APP_LOGO_URL'));
  a.product.logoUrl = '';
  a.components.s3 = { ...connected, S3_PUBLIC_ORIGIN: 'https://*.example.com' };
  const legacyStorage = render(a, {}, { secrets });
  assert.equal(legacyStorage.env.S3_PUBLIC_ORIGIN, 'https://*.example.com');
  assert.ok(!legacyStorage.invalid.includes('S3_PUBLIC_ORIGIN'));
  a.product.logoUrl = 'https://*.example.com/s3/logo.png';
  assert.ok(render(a, {}, { secrets }).invalid.includes('APP_LOGO_URL'));
});

test('a setting made by hand for a component (its keys) survives a re-run while it is on', () => {
  const a = answers();
  a.components.vault = { mode: 'install' };
  const kept = render(a, {
    VAULT_ADMIN_TOKEN: 'argon2-hash',
    VAULT_ADMIN_IPS: '192.0.2.10/32',
  }).env;
  assert.equal(kept.VAULT_ADMIN_TOKEN, 'argon2-hash');
  assert.equal(kept.VAULT_ADMIN_IPS, '192.0.2.10/32');
  a.components.vault = { mode: 'skip' };
  assert.equal(render(a, { VAULT_ADMIN_TOKEN: 'argon2-hash' }).env.VAULT_ADMIN_TOKEN, undefined);
});

test('the default images are the ones release.yml publishes (ghcr.io/<this repository>)', () => {
  // The repo was renamed saas-agent-starter -> orgfold after v0.2.0: release.yml pushes to
  // ghcr.io/${GITHUB_REPOSITORY}, so a stale default silently installed the old release.
  const repo = 'ghcr.io/mihailorama/orgfold';
  for (const f of ['scripts/infra.mjs', 'scripts/deploy.mjs']) {
    const src = readFileSync(new URL(`../${f}`, import.meta.url), 'utf8');
    assert.match(src, new RegExp(`UPSTREAM(_REPO)? = '${repo}'`), f);
  }
});
