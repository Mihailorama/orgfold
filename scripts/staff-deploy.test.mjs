import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { staffCredentialOwners, staffDeployment } from './staff-deploy.mjs';

const compose = readFileSync(new URL('../compose.prod.yaml', import.meta.url), 'utf8');
const staff = {
  orgId: 'staff-org',
  seats: {
    'account-first': { name: 'first', membershipId: 'membership-first' },
    'account-second': { name: 'second', membershipId: 'membership-second' },
  },
};
const env = {
  APP_DOMAIN: 'app.example.test',
  STAFF_AGENT_DOMAIN: 'agents.example.test',
  STAFF_AGENT_SEATS: JSON.stringify(staff),
  STAFF_AGENT_MODEL_URL: 'https://model.example.test/v1',
  STAFF_AGENT_MODEL: 'tool-capable-model',
  STAFF_AGENT_MODEL_KEY_FIRST: 'fixture-provider-key-first',
  STAFF_AGENT_MODEL_KEY_SECOND: 'fixture-provider-key-second',
  SSO_STAFF_AGENT_GATE_SECRET: 'c'.repeat(64),
  BETTER_AUTH_SECRET: 'b'.repeat(64),
};
const agentConfig = (rendered, seat) => {
  const prefix = `  staff-${seat}: `;
  const entry = rendered.split('\n').find((line) => line.startsWith(`${prefix}{"content":`));
  return JSON.parse(JSON.parse(entry.slice(prefix.length)).content);
};

test('managed staff proxy bounds the lifetime of a connection authorized at upgrade', () => {
  const caddy = readFileSync(new URL('../deploy/Caddyfile', import.meta.url), 'utf8');
  const staffProxy = caddy.split('(staff_workspace) {')[1].split('\n{$APP_DOMAIN}', 1)[0];
  assert.match(
    staffProxy,
    /forward_auth api:3000 [\s\S]+reverse_proxy \{args\[2\]\} \{\s+stream_timeout 1m\b/,
  );
});

test('managed seats get distinct state and credentials with ingress through the existing gate', () => {
  const out = staffDeployment(env, compose);
  assert.match(
    out.compose,
    /^ {4}networks: \[default, builders, tests, seo, agents, staff-first, staff-second\]$/m,
  );
  assert.match(out.compose, /networks: \["staff-first"\]/);
  assert.match(out.compose, /networks: \["staff-second"\]/);
  assert.match(out.compose, /"OAUTH2_PROXY_ALLOWED_GROUPS":"agent-workspace:first"/);
  const generated = out.compose.split('  # managed staff services\n')[1].split('\n  caddy:', 1)[0];
  assert.doesNotMatch(
    generated,
    /COOKIE_DOMAINS|WHITELIST_DOMAINS|docker\.sock|fixture-provider-key/,
  );
  assert.deepEqual(agentConfig(out.compose, 'first').platform_toolsets.cli, []);
  assert.deepEqual(agentConfig(out.compose, 'first').agent, {
    coding_context: 'off',
    disabled_toolsets: ['project'],
  });
  assert.match(out.site, /^first\.agents\.example\.test \{/m);
  assert.match(
    out.site,
    /import staff_workspace first staff-first-gate:4180 staff-first-agent:9119/,
  );
  assert.equal(
    out.secrets.SSO_STAFF_AGENT_GATE_REDIRECT_URIS,
    'https://first.agents.example.test/oauth2/callback,https://second.agents.example.test/oauth2/callback',
  );
  assert.notEqual(out.secrets.STAFF_RUNTIME_COOKIE_FIRST, out.secrets.STAFF_RUNTIME_COOKIE_SECOND);
  assert.notEqual(
    out.secrets.STAFF_RUNTIME_DASHBOARD_FIRST,
    out.secrets.STAFF_RUNTIME_DASHBOARD_SECOND,
  );
  assert.deepEqual(staffDeployment(env, compose), out);

  const replacement = structuredClone(staff);
  replacement.seats['account-first'].membershipId = 'new-membership';
  const replaced = staffDeployment(
    { ...env, STAFF_AGENT_SEATS: JSON.stringify(replacement) },
    compose,
  );
  const volumes = (value) => value.compose.match(/staff-state-[a-f0-9]+(?=:\/opt\/data)/g);
  assert.notEqual(volumes(out)[0], volumes(replaced)[0]);
  assert.equal(volumes(out)[1], volumes(replaced)[1]);
  assert.notEqual(
    out.secrets.STAFF_RUNTIME_DASHBOARD_FIRST,
    replaced.secrets.STAFF_RUNTIME_DASHBOARD_FIRST,
  );
});

test('manual installations stay valid and invalid managed input fails before deployment', () => {
  assert.equal(staffDeployment({ STAFF_AGENT_SEATS: JSON.stringify(staff) }, compose), null);
  assert.throws(
    () => staffDeployment({ ...env, STAFF_AGENT_DOMAIN: 'bad\n}' }, compose),
    /STAFF_AGENT_DOMAIN/,
  );
  assert.throws(
    () => staffDeployment({ ...env, STAFF_AGENT_MODEL_KEY_SECOND: '' }, compose),
    /STAFF_AGENT_MODEL_KEY_SECOND/,
  );
  assert.throws(
    () =>
      staffDeployment(
        { ...env, STAFF_AGENT_MODEL_KEY_SECOND: env.STAFF_AGENT_MODEL_KEY_FIRST },
        compose,
      ),
    /distinct model credentials/,
  );
  assert.throws(
    () =>
      staffDeployment(
        { ...env, SSO_STAFF_AGENT_GATE_REDIRECT_URIS: 'https://else.example.test/' },
        compose,
      ),
    /SSO_STAFF_AGENT_GATE_REDIRECT_URIS/,
  );
});

test('manual legacy grants with unknown membership stay retired and parser errors keep input private', () => {
  const key = 'a'.repeat(64);
  const hash = (value) => createHash('sha256').update(value).digest('hex');
  assert.deepEqual(
    staffCredentialOwners(
      {
        STAFF_AGENT_SEATS: JSON.stringify({
          orgId: 'org',
          seats: { user: 'seat' },
          projectReads: { [key]: { userId: 'user', projectIds: ['project'] } },
        }),
      },
      hash,
    ),
    [[key, 'retired']],
  );
  assert.throws(() => staffCredentialOwners({ STAFF_AGENT_SEATS: 'pasted-fixture-secret' }, hash), {
    message: 'invalid STAFF_AGENT_SEATS',
  });
});

test('a project key goes only to its assigned runtime and needs a matching grant and feature flag', () => {
  const key = 'a'.repeat(64);
  const digest = createHash('sha256').update(key).digest('hex');
  const staffWithReads = JSON.stringify({
    ...staff,
    projectReads: {
      [digest]: {
        userId: 'account-first',
        membershipId: 'membership-first',
        projectIds: ['fc092840-882e-42a9-b766-d7d6af9be6c4'],
      },
    },
  });
  const settings = {
    ...env,
    CADDY_TLS: 'internal',
    FLAGS_ON: 'mcp-server',
    STAFF_AGENT_SEATS: staffWithReads,
    STAFF_AGENT_PROJECT_KEY_FIRST: key,
  };
  const { compose: rendered, site, secrets } = staffDeployment(settings, compose);
  const first = rendered.split('\n  staff-first-agent:\n')[1].split('\n  staff-second-gate:', 1)[0];
  assert.match(first, /"HERMES_TUI_TOOLSETS":"orgfold"/);
  assert.deepEqual(agentConfig(rendered, 'first').platform_toolsets.cli, ['orgfold']);
  assert.deepEqual(agentConfig(rendered, 'second').platform_toolsets.cli, []);
  assert.match(rendered, /STAFF_AGENT_PROJECT_KEY_FIRST:\?set /);
  assert.match(rendered, /Bearer \$\$\{ORGFOLD_PROJECT_READ_KEY\}/);
  const second = rendered.split('\n  staff-second-agent:\n')[1].split('\n  #', 1)[0];
  assert.doesNotMatch(second, /ORGFOLD_PROJECT_READ_KEY/);
  assert.doesNotMatch(rendered, new RegExp(key));
  assert.doesNotMatch(site, new RegExp(key));
  assert.equal(Object.values(secrets).includes(key), false);
  assert.throws(
    () => staffDeployment({ ...settings, FLAGS_OFF: 'mcp-server' }, compose),
    /FLAGS_ON/,
  );
  assert.throws(
    () => staffDeployment({ ...settings, STAFF_AGENT_PROJECT_KEY_SECOND: key }, compose),
    /grant for this membership/,
  );
  assert.throws(
    () => staffDeployment({ ...settings, STAFF_AGENT_MODEL_KEY_SECOND: key }, compose),
    /inference credential/,
  );
});
