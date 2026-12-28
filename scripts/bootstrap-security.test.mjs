import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const guard = new URL('../deploy/setup/docker-public-guard.sh', import.meta.url);
const bootstrap = readFileSync(new URL('../deploy/setup/bootstrap.sh', import.meta.url), 'utf8');

test('ORGFOLD-163: a Docker activity-query error is never treated as an inactive daemon', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-activity-'));
  writeFileSync(
    join(dir, 'systemctl'),
    '#!/usr/bin/env node\nif(process.env.QUERY_ERROR)process.exit(1);process.stdout.write(process.env.ACTIVITY??"");',
    { mode: 0o755 },
  );
  const run = (activity, error = '') =>
    spawnSync('sh', ['-s'], {
      env: {
        ...process.env,
        PATH: `${dir}:${process.env.PATH}`,
        STEP: 'docker-state',
        ACTIVITY: activity,
        QUERY_ERROR: error,
      },
      input: bootstrap,
      encoding: 'utf8',
    });
  try {
    for (const state of [
      'active',
      'reloading',
      'inactive',
      'failed',
      'activating',
      'deactivating',
    ]) {
      const result = run(state);
      assert.equal(result.status, 0);
      assert.equal(result.stdout.trim(), state);
    }
    for (const result of [run('active', 'communication failure'), run(''), run('unknown')]) {
      assert.notEqual(result.status, 0);
      assert.equal(result.stdout, '');
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ORGFOLD-163: guard is idempotent, precedes Docker RETURN and covers both route interfaces', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-guard-'));
  const stateFile = join(dir, 'rules.json');
  const initial = {
    iptables: { 'DOCKER-USER': [['-j', 'RETURN']], FORWARD: [] },
    ip6tables: { FORWARD: [] },
  };
  writeFileSync(stateFile, JSON.stringify(initial));
  writeFileSync(
    join(dir, 'ip'),
    '#!/usr/bin/env node\nif(process.env.FAIL_ROUTE6&&process.argv.includes("-6"))process.exit(1);process.stdout.write(process.env[process.argv.includes("-4")?"ROUTES4":"ROUTES6"]??"");',
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, 'iptables'),
    `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const file=process.env.TABLE_STATE,state=JSON.parse(fs.readFileSync(file,'utf8'));
const table=state[path.basename(process.argv[1])];
const [op,chain,...args]=process.argv.slice(4);
if(op==='-S') {
  if(!table[chain])process.exit(1);
  process.stdout.write(['-N '+chain,...table[chain].map(r=>'-A '+chain+' '+r.join(' '))].join('\\n')+'\\n');
  process.exit(0);
}
if(op==='-N') { if(table[chain])process.exit(1); table[chain]=[]; }
else {
  if(!table[chain])process.exit(1);
  const at=table[chain].findIndex(r=>JSON.stringify(r)===JSON.stringify(args));
  if(op==='-C')process.exit(at<0?1:0);
  if(op==='-D') { if(at<0)process.exit(1); table[chain].splice(at,1); }
  else if(op==='-A')table[chain].push(args);
  else if(op==='-I')table[chain].splice(Number(args[0])-1,0,args.slice(1));
  else process.exit(2);
}
fs.writeFileSync(file,JSON.stringify(state));
`,
    { mode: 0o755 },
  );
  symlinkSync('iptables', join(dir, 'ip6tables'));
  writeFileSync(
    join(dir, 'ufw'),
    '#!/usr/bin/env node\nconsole.log(process.env.LC_ALL!=="C"?"Estado: activo":"Status: "+(process.env.UFW_ACTIVE==="0"?"inactive":"active"));',
    { mode: 0o755 },
  );
  writeFileSync(
    join(dir, 'docker'),
    '#!/usr/bin/env node\nprocess.stdout.write(process.env.FIREWALL_BACKEND??"iptables");',
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    TABLE_STATE: stateFile,
    KEEP_PORTS: '',
    ROUTES4: 'default via 192.0.2.1 dev eth0\n',
    ROUTES6: 'default via fe80::1 dev wan6\n',
  };
  try {
    execFileSync('sh', [guard.pathname], { env });
    const first = JSON.parse(readFileSync(stateFile, 'utf8'));
    execFileSync('sh', [guard.pathname], { env: { ...env, LC_ALL: 'es_ES.UTF-8' } });
    execFileSync('sh', [guard.pathname, '--check-backend'], { env: { ...env, UFW_ACTIVE: '0' } });
    execFileSync('sh', [guard.pathname], { env });
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), first);
    for (const extra of [{ UFW_ACTIVE: '0' }, { FIREWALL_BACKEND: 'nftables' }]) {
      assert.notEqual(spawnSync('sh', [guard.pathname], { env: { ...env, ...extra } }).status, 0);
      assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), first);
    }
    assert.notEqual(
      spawnSync('sh', [guard.pathname, '--prepare'], { env: { ...env, UFW_ACTIVE: '0' } }).status,
      0,
    );
    for (const table of Object.values(first)) {
      assert.deepEqual(table['DOCKER-USER'][0], ['-j', 'ORGFOLD-PUBLIC']);
      assert.ok(table.FORWARD.some((r) => r.join(' ') === '-j DOCKER-USER'));
      for (const iface of ['eth0', 'wan6']) {
        const rules = table['ORGFOLD-PUBLIC'].filter((r) => r[1] === iface);
        assert.equal(rules.length, 4);
        assert.deepEqual(rules.at(-1), [
          '-i',
          iface,
          '-m',
          'conntrack',
          '--ctstate',
          'NEW',
          '-j',
          'DROP',
        ]);
        for (const rule of rules.slice(0, -1)) {
          assert.ok(rule.includes('--ctorigdstport'));
          assert.ok(['80', '443'].includes(rule[rule.indexOf('--ctorigdstport') + 1]));
        }
      }
      assert.ok(table['ORGFOLD-PUBLIC'].every((r) => r.includes('NEW')));
    }
    const missingRoute = spawnSync('sh', [guard.pathname], {
      env: { ...env, ROUTES4: '', ROUTES6: '' },
      encoding: 'utf8',
    });
    assert.notEqual(missingRoute.status, 0);
    assert.match(missingRoute.stderr, /Cannot detect/);
    const partialRoute = spawnSync('sh', [guard.pathname], {
      env: { ...env, FAIL_ROUTE6: '1' },
      encoding: 'utf8',
    });
    assert.notEqual(partialRoute.status, 0);
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), first);
    // ORGFOLD-132: the bootstrap exceptions must also survive both Docker startup hooks.
    const approved = { ...env, KEEP_PORTS: '51820/udp 8443/tcp' };
    execFileSync('sh', [guard.pathname, '--prepare'], { env: approved });
    execFileSync('sh', [guard.pathname], { env: approved });
    for (const table of Object.values(JSON.parse(readFileSync(stateFile, 'utf8')))) {
      for (const iface of ['eth0', 'wan6']) {
        const rules = table['ORGFOLD-PUBLIC'].filter((r) => r[1] === iface);
        assert.deepEqual(
          rules.map((r) =>
            r.at(-1) === 'DROP' ? 'DROP' : `${r[r.indexOf('--ctorigdstport') + 1]}/${r[3]}`,
          ),
          ['8443/tcp', '51820/udp', '443/udp', '443/tcp', '80/tcp', 'DROP'],
        );
      }
    }
    writeFileSync(stateFile, JSON.stringify({ ...initial, iptables: { FORWARD: [] } }));
    const missingDocker = spawnSync('sh', [guard.pathname], { env, encoding: 'utf8' });
    assert.notEqual(missingDocker.status, 0);
    assert.match(missingDocker.stderr, /iptables firewall backend/);
    execFileSync('sh', [guard.pathname, '--prepare'], { env });
    assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')).iptables['DOCKER-USER'][0], [
      '-j',
      'ORGFOLD-PUBLIC',
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ORGFOLD-163: provider removal requires approval for the exact current inventory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-provider-'));
  const removal = join(dir, 'removed.json');
  writeFileSync(
    join(dir, 'dpkg-query'),
    '#!/usr/bin/env node\nprocess.stdout.write(process.env.PROVIDER_FIXTURE??"");',
    { mode: 0o755 },
  );
  writeFileSync(join(dir, 'id'), '#!/bin/sh\necho 0\n', { mode: 0o755 });
  writeFileSync(
    join(dir, 'dpkg'),
    '#!/usr/bin/env node\nconst fs=require("fs"),f=process.env.REMOVAL_FILE,a=process.argv.slice(2);let calls=[];try{calls=JSON.parse(fs.readFileSync(f,"utf8"))}catch{};calls.push(a);fs.writeFileSync(f,JSON.stringify(calls));if(process.env.REVERSE_DEPENDENCY && a.includes("--no-act"))process.exit(1);',
    { mode: 0o755 },
  );
  const env = {
    ...process.env,
    PATH: `${dir}:${process.env.PATH}`,
    REMOVAL_FILE: removal,
    PROVIDER_FIXTURE: 'installed qemu-guest-agent:amd64\nconfig-files open-vm-tools\n',
  };
  const run = (step, approved, dependency = '') =>
    spawnSync('sh', ['-s'], {
      env: {
        ...env,
        STEP: step,
        PROVIDER_AGENTS_APPROVED: approved,
        REVERSE_DEPENDENCY: dependency,
      },
      input: bootstrap,
      encoding: 'utf8',
    });
  try {
    assert.equal(run('provider-agents').stdout.trim(), 'qemu-guest-agent');
    for (const approved of ['', 'open-vm-tools']) {
      assert.notEqual(run('remove-provider-agents', approved).status, 0);
      assert.throws(() => readFileSync(removal), /ENOENT/);
    }
    const result = run('remove-provider-agents', 'qemu-guest-agent');
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(readFileSync(removal, 'utf8')), [
      ['--no-act', '--remove', 'qemu-guest-agent'],
      ['--remove', 'qemu-guest-agent'],
    ]);
    rmSync(removal);
    assert.notEqual(run('remove-provider-agents', 'qemu-guest-agent', 'present').status, 0);
    assert.deepEqual(JSON.parse(readFileSync(removal, 'utf8')), [
      ['--no-act', '--remove', 'qemu-guest-agent'],
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ORGFOLD-163: startup-verified services drop capabilities and privilege escalation', () => {
  const config = JSON.parse(
    execFileSync(
      'docker',
      ['compose', '-f', 'compose.prod.yaml', '--profile', '*', 'config', '--format', 'json'],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          IMAGE_API: 'fixture:test',
          IMAGE_WEB: 'fixture:test',
          IMAGE_WORKER: 'fixture:test',
          APP_DOMAIN: 'example.test',
          CADDY_TLS: 'internal',
          TEMPORAL_DB_PASSWORD: 'local-dev-password',
        },
      },
    ),
  );
  const services = [
    'caddy',
    'migrate',
    'api',
    'worker',
    'llm-cli',
    'web',
    'redis',
    'temporal-setup',
    'temporal',
    'temporal-namespace',
    'postgres',
    's3',
    'vault-db',
    'umami-db',
    'umami',
    'vault',
  ];
  for (const name of services) {
    const service = config.services[name];
    assert.deepEqual(service.security_opt, ['no-new-privileges:true'], name);
    assert.deepEqual(service.cap_drop, ['ALL'], name);
    assert.equal(service.privileged, undefined, name);
    assert.ok(
      !(service.cap_add ?? []).some((cap) => ['SYS_ADMIN', 'NET_ADMIN', 'NET_RAW'].includes(cap)),
      name,
    );
  }
});
