import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

test('ORGFOLD-163: Caddy can read the Umami readiness marker without DAC_OVERRIDE', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-umami-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, 'sites'));
  writeFileSync(join(dir, '.env'), 'UMAMI_ADMIN_PASSWORD=fixture-password\n', { mode: 0o600 });
  writeFileSync(join(dir, 'docker'), '#!/bin/sh\ncat >/dev/null\n', { mode: 0o755 });
  const result = spawnSync(
    'sh',
    [
      '-c',
      'umask 077; sh "$1"',
      'sh',
      new URL('../deploy/setup/umami-admin.sh', import.meta.url).pathname,
    ],
    {
      cwd: dir,
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
      encoding: 'utf8',
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(statSync(join(dir, 'sites/umami.ready')).mode & 0o777, 0o644);
  assert.equal(statSync(join(dir, '.env')).mode & 0o077, 0);
});
