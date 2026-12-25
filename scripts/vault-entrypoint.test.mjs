import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const compose = readFileSync(new URL('../compose.prod.yaml', import.meta.url), 'utf8');
const vault = compose.split('\n  vault:\n')[1].split('\n  # ---', 1)[0];
const command = vault
  .match(/ {4}command:\n {6}- >-\n([\s\S]*?) {4}environment:\n/)[1]
  .trim()
  .replaceAll('$$', '$');
assert.equal(command.split('exec /start.sh').length, 2);
const run = (only, secret) =>
  spawnSync('/bin/sh', ['-c', command.replace('exec /start.sh', 'exec /bin/true')], {
    encoding: 'utf8',
    env: { SSO_ONLY: only, SSO_CLIENT_SECRET: secret, ADMIN_TOKEN: '', SMTP_HOST: '' },
  });

const renderedOnly = (values) => {
  const setting = vault.match(/^ {6}- SSO_ONLY=(.*)$/m)[1];
  const image = vault.match(/^ {4}image: (.*)$/m)[1];
  const result = spawnSync(
    'docker',
    [
      'compose',
      '--env-file',
      '/dev/null',
      '-p',
      'vault-entrypoint-test',
      '-f',
      '-',
      'config',
      '--format',
      'json',
    ],
    {
      input: `services:\n  vault:\n    image: ${image}\n    environment:\n      - SSO_ONLY=${setting}\n`,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...values },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout).services.vault.environment.SSO_ONLY;
};

test('Compose preserves an explicitly empty SSO-only setting for validation', () => {
  assert.equal(renderedOnly({}), 'false');
  const empty = renderedOnly({ VAULT_SSO_ONLY: '' });
  assert.equal(empty, '');
  assert.notEqual(run(empty, '').status, 0);
});

test('ORGFOLD-97: SSO-only vault startup fails closed without a client secret', () => {
  const result = run('true', '');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /VAULT_SSO_ONLY.*secret/);
});

test('vault startup retains the explicit password-compatible and configured SSO modes', () => {
  for (const [only, secret] of [
    ['false', ''],
    ['false', 'local-dev-client-secret'],
    ['true', 'local-dev-client-secret'],
  ]) {
    const result = run(only, secret);
    assert.equal(result.status, 0, result.stderr);
  }
});

test('invalid SSO-only settings never silently enable password login', () => {
  for (const only of ['', '1', 'TRUE', 'invalid']) {
    const result = run(only, '');
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /VAULT_SSO_ONLY must be true or false/);
  }
});
