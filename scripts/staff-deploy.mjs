import { createHash, createHmac } from 'node:crypto';

const seatName = /^[a-z0-9](?:[a-z0-9-]{0,30}[a-z0-9])?$/;
const dnsName = /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const record = (value) => value && typeof value === 'object' && !Array.isArray(value);
const required = (env, key, minimum = 1) => {
  const value = env[key];
  if (!value || value.length < minimum || /\s/.test(value)) throw new Error(`set ${key}`);
  return value;
};
const ref = (key) => `\${${key}:?set ${key}}`;
const yaml = (value) => JSON.stringify(value);
const digest = (value) => createHash('sha256').update(value).digest('hex');
const keyPattern = /^[A-Za-z0-9._~+/=-]+$/;
const STAFF_GATE_MIB = 64;
const STAFF_AGENT_MIB = 2048;
export const STAFF_WORKSPACE_MIB = STAFF_GATE_MIB + STAFF_AGENT_MIB;

/** Also runs against old dotenv snapshots in the target's API container. Keep it self-contained. */
export function staffCredentialOwners(env, hash) {
  const bindings = [];
  if (!env.STAFF_AGENT_SEATS) return bindings;
  let staff;
  try {
    staff = JSON.parse(env.STAFF_AGENT_SEATS);
    if (!staff || typeof staff.orgId !== 'string') throw new Error();
  } catch {
    throw new Error('invalid STAFF_AGENT_SEATS');
  }
  const owner = (user, membership) => hash(JSON.stringify([staff.orgId, user, membership]));
  for (const [key, grant] of Object.entries(staff.projectReads ?? {})) {
    if (!/^[a-f0-9]{64}$/.test(key)) continue;
    const membershipId = grant?.membershipId;
    const assignment =
      typeof grant?.userId === 'string' && typeof membershipId === 'string' && membershipId
        ? `project:${owner(grant.userId, membershipId)}`
        : 'retired';
    bindings.push([key, assignment]);
  }
  if (!env.STAFF_AGENT_DOMAIN) return bindings;
  for (const [user, seat] of Object.entries(staff.seats ?? {})) {
    if (!seat?.membershipId || typeof seat.name !== 'string') continue;
    const suffix = seat.name.toUpperCase().replaceAll('-', '_');
    const key = env[`STAFF_AGENT_MODEL_KEY_${suffix}`];
    if (key) bindings.push([hash(key), `model:${owner(user, seat.membershipId)}`]);
  }
  return bindings;
}

// ORGFOLD-142: render from encrypted deployment settings. Compose files and Caddy sites
// carry references only, and the same release snapshot covers both routes and services.
export function staffDeployment(env, compose) {
  if (Object.keys(env).some((key) => key.startsWith('STAFF_RUNTIME_'))) {
    throw new Error('STAFF_RUNTIME_ keys are reserved by the installer');
  }
  const domain = env.STAFF_AGENT_DOMAIN;
  if (!domain) return null;
  if (!dnsName.test(domain) || domain.length > 220) throw new Error('invalid STAFF_AGENT_DOMAIN');
  if (env.SSO_STAFF_AGENT_GATE_REDIRECT_URIS) {
    throw new Error('remove SSO_STAFF_AGENT_GATE_REDIRECT_URIS for managed staff workspaces');
  }
  let staff;
  try {
    staff = JSON.parse(env.STAFF_AGENT_SEATS ?? '');
  } catch {
    throw new Error('invalid STAFF_AGENT_SEATS');
  }
  if (!record(staff) || typeof staff.orgId !== 'string' || !staff.orgId || !record(staff.seats)) {
    throw new Error('STAFF_AGENT_SEATS requires an organization and a seats object');
  }
  const seats = Object.entries(staff.seats);
  if (
    staff.projectReads !== undefined &&
    (!record(staff.projectReads) ||
      Object.values(staff.projectReads).some(
        (grant) => !record(grant) || !Object.hasOwn(staff.seats, grant.userId),
      ))
  ) {
    throw new Error('STAFF_AGENT_SEATS projectReads must belong to assigned staff accounts');
  }
  if (!seats.length) return null;
  const app = env.BETTER_AUTH_URL || `https://${env.APP_DOMAIN}`;
  const appUrl = URL.parse(app);
  if (appUrl?.protocol !== 'https:' || appUrl.origin !== app) {
    throw new Error('managed staff workspaces require an HTTPS Orgfold origin');
  }
  const gateSecret = required(env, 'SSO_STAFF_AGENT_GATE_SECRET', 32);
  if (!keyPattern.test(gateSecret)) {
    throw new Error('invalid SSO_STAFF_AGENT_GATE_SECRET');
  }
  const secret = required(env, 'BETTER_AUTH_SECRET', 32);
  const model = required(env, 'STAFF_AGENT_MODEL');
  const endpoint = URL.parse(required(env, 'STAFF_AGENT_MODEL_URL'));
  if (
    !endpoint ||
    !['https:', 'http:'].includes(endpoint.protocol) ||
    endpoint.username ||
    endpoint.password ||
    endpoint.search ||
    endpoint.hash
  ) {
    throw new Error('invalid STAFF_AGENT_MODEL_URL');
  }

  const names = new Set();
  const modelKeys = new Set();
  const redirects = [];
  const networks = [];
  const volumes = [];
  const configs = [];
  const services = [];
  const caddyEnv = {};
  const secrets = {};
  const sites = [];
  const projectDigests = new Set();
  for (const [hash, grant] of Object.entries(staff.projectReads ?? {})) {
    if (
      !/^[a-f0-9]{64}$/.test(hash) ||
      !grant.membershipId ||
      grant.membershipId !== staff.seats[grant.userId]?.membershipId ||
      !Array.isArray(grant.projectIds) ||
      !grant.projectIds.length
    ) {
      throw new Error('STAFF_AGENT_SEATS projectReads must match the current staff membership');
    }
    projectDigests.add(hash);
  }
  const serviceImage = (service) => {
    const section = compose.split(`\n  ${service}:\n`)[1]?.split(/\n {2}\S/, 1)[0];
    const image = /^ {4}image: (\S+@sha256:[a-f0-9]{64})$/m.exec(section ?? '')?.[1];
    if (!image) throw new Error(`staff workspaces require the release's pinned ${service} image`);
    return image;
  };
  const gateImage = serviceImage('gate');
  const agentImage = serviceImage('hermes');
  const internal = env.CADDY_TLS === 'internal';
  for (const [user, seat] of seats) {
    if (
      !user ||
      !record(seat) ||
      typeof seat.name !== 'string' ||
      !seatName.test(seat.name) ||
      typeof seat.membershipId !== 'string' ||
      !seat.membershipId ||
      names.has(seat.name)
    ) {
      throw new Error('STAFF_AGENT_SEATS requires unique DNS labels with current membership IDs');
    }
    const name = seat.name;
    names.add(name);
    const host = `${name}.${domain}`;
    if (host === appUrl.hostname) throw new Error('a staff workspace cannot use the app hostname');
    const suffix = name.toUpperCase().replaceAll('-', '_');
    const keyName = `STAFF_AGENT_MODEL_KEY_${suffix}`;
    const key = required(env, keyName);
    if (!keyPattern.test(key)) throw new Error(`invalid ${keyName}`);
    if (
      [env.LLM_CLI_TOKEN, env.SSO_STAFF_AGENT_GATE_SECRET, secret].includes(key) ||
      projectDigests.has(digest(key))
    ) {
      throw new Error(`${keyName} must be an inference credential`);
    }
    if (modelKeys.has(key)) throw new Error('managed workspaces need distinct model credentials');
    modelKeys.add(key);
    const projectKey = `STAFF_AGENT_PROJECT_KEY_${suffix}`;
    const projectToken = env[projectKey];
    if (projectToken) {
      if (projectToken === key)
        throw new Error(`${projectKey} must be separate from the model key`);
      const grant = staff.projectReads?.[digest(projectToken)];
      if (
        !/^[a-f0-9]{64}$/.test(projectToken) ||
        grant?.userId !== user ||
        grant.membershipId !== seat.membershipId ||
        !Array.isArray(grant.projectIds) ||
        !grant.projectIds.length
      ) {
        throw new Error(`${projectKey} needs a projectReads grant for this membership`);
      }
      const flag = (key) =>
        (env[key] ?? '').split(',').some((item) => item.trim() === 'mcp-server');
      if (!flag('FLAGS_ON') || flag('FLAGS_OFF')) {
        throw new Error(`${projectKey} requires mcp-server in FLAGS_ON and enabled`);
      }
    }
    const identity = JSON.stringify([staff.orgId, user, seat.membershipId]);
    const owner = digest(identity);
    const volume = `staff-state-${owner.slice(0, 24)}`;
    if (volumes.includes(volume))
      throw new Error('staff workspaces must have distinct memberships');
    const network = `staff-${name}`;
    const dashboard = `STAFF_RUNTIME_DASHBOARD_${suffix}`;
    const cookie = `STAFF_RUNTIME_COOKIE_${suffix}`;
    const derive = (purpose) => createHmac('sha256', secret).update(`staff:${purpose}:${owner}`);
    secrets[dashboard] = derive('dashboard').digest('hex');
    secrets[cookie] = `${derive('cookie').digest('base64url')}=`;
    caddyEnv[dashboard] = ref(dashboard);
    const url = `https://${host}${appUrl.port ? `:${appUrl.port}` : ''}`;
    const redirect = `${url}/oauth2/callback`;
    redirects.push(redirect);
    networks.push(network);
    volumes.push(volume);
    const container = (id, image, options) =>
      `  ${id}:\n    image: ${image}\n${Object.entries(options)
        .map(([k, v]) => `    ${k}: ${yaml(v)}`)
        .join('\n')}`;
    services.push(
      container(`${network}-gate`, gateImage, {
        restart: 'unless-stopped',
        mem_limit: `${STAFF_GATE_MIB}m`,
        networks: [network],
        depends_on: {
          caddy: { condition: 'service_started' },
          api: { condition: 'service_healthy' },
        },
        ...(internal && { volumes: ['./.caddy-root.crt:/etc/orgfold/ca.crt:ro'] }),
        environment: {
          OAUTH2_PROXY_PROVIDER: 'oidc',
          OAUTH2_PROXY_OIDC_ISSUER_URL: `${app}/api/auth`,
          OAUTH2_PROXY_CLIENT_ID: 'staff-agent-gate',
          OAUTH2_PROXY_CLIENT_SECRET: ref('SSO_STAFF_AGENT_GATE_SECRET'),
          OAUTH2_PROXY_REDIRECT_URL: redirect,
          OAUTH2_PROXY_COOKIE_SECRET: ref(cookie),
          OAUTH2_PROXY_COOKIE_SECURE: 'true',
          OAUTH2_PROXY_EMAIL_DOMAINS: '*',
          OAUTH2_PROXY_SCOPE: 'openid email profile groups',
          OAUTH2_PROXY_OIDC_GROUPS_CLAIM: 'groups',
          OAUTH2_PROXY_ALLOWED_GROUPS: `agent-workspace:${name}`,
          OAUTH2_PROXY_CODE_CHALLENGE_METHOD: 'S256',
          OAUTH2_PROXY_SKIP_PROVIDER_BUTTON: 'true',
          OAUTH2_PROXY_REVERSE_PROXY: 'true',
          OAUTH2_PROXY_SET_XAUTHREQUEST: 'true',
          OAUTH2_PROXY_PASS_ACCESS_TOKEN: 'true',
          OAUTH2_PROXY_HTTP_ADDRESS: '0.0.0.0:4180',
          ...(internal && { OAUTH2_PROXY_PROVIDER_CA_FILES: '/etc/orgfold/ca.crt' }),
        },
      }),
      container(`${network}-agent`, agentImage, {
        restart: 'unless-stopped',
        mem_limit: `${STAFF_AGENT_MIB}m`,
        networks: [network],
        command: ['gateway', 'run'],
        environment: {
          HERMES_DASHBOARD: '1',
          HERMES_DASHBOARD_PUBLIC_URL: url,
          HERMES_DASHBOARD_SESSION_TOKEN: ref(dashboard),
          HERMES_LLM_API_KEY: ref(keyName),
          ...(projectToken && { ORGFOLD_PROJECT_READ_KEY: ref(projectKey) }),
        },
        configs: [{ source: network, target: '/etc/hermes/config.yaml' }],
        volumes: [
          `${volume}:/opt/data`,
          ...(internal && projectToken ? ['./.caddy-root.crt:/etc/orgfold/ca.crt:ro'] : []),
        ],
        healthcheck: {
          test: ['CMD', 'curl', '-fsS', '-o', '/dev/null', 'http://127.0.0.1:9119/api/status'],
          interval: '10s',
          start_period: '60s',
          retries: 12,
        },
      }),
    );
    configs.push(
      `  ${network}: ${yaml({
        content: yaml({
          platform_toolsets: { cli: projectToken ? ['orgfold'] : [] },
          agent: { coding_context: 'off', disabled_toolsets: ['project'] },
          model: {
            provider: 'custom',
            base_url: endpoint.href,
            default: model,
            key_env: 'HERMES_LLM_API_KEY',
            streaming: false,
          },
          ...(projectToken && {
            mcp_servers: {
              orgfold: {
                url: `${app}/mcp`,
                headers: { Authorization: `Bearer \${ORGFOLD_PROJECT_READ_KEY}` },
                ...(internal && { ssl_verify: '/etc/orgfold/ca.crt' }),
              },
            },
          }),
        }).replaceAll('$', () => '$$'),
      })}`,
    );
    sites.push(
      `${host} {\n\timport staff_workspace ${name} ${network}-gate:4180 ${network}-agent:9119 {$${dashboard}}\n}`,
    );
  }
  secrets.SSO_STAFF_AGENT_GATE_REDIRECT_URIS = redirects.join(',');
  secrets.STAFF_RUNTIME_NETWORKS = networks.join(' ');
  const insert = (marker, lines) => {
    if (!compose.includes(marker))
      throw new Error('release does not support managed staff workspaces');
    compose = compose.replace(marker, () => `${marker}\n${lines}`);
  };
  insert(
    '      # managed staff environment',
    Object.entries(caddyEnv)
      .map(([key, value]) => `      ${key}: ${yaml(value)}`)
      .join('\n'),
  );
  const caddyNetworks =
    /^ {4}networks: \[default, builders, tests, seo, agents(?:, paperclip(?:, t3code, paseo, bb(?:, dbhub)?)?)?\]$/m;
  if (!caddyNetworks.test(compose))
    throw new Error('release does not support managed staff ingress');
  compose = compose.replace(
    caddyNetworks,
    (line) => `${line.slice(0, -1)}, ${networks.join(', ')}]`,
  );
  insert('  # managed staff services', services.join('\n'));
  insert('  # managed staff volumes', volumes.map((key) => `  ${key}:`).join('\n'));
  insert('  # managed staff networks', networks.map((key) => `  ${key}:`).join('\n'));
  insert('  # managed staff configs', configs.join('\n'));
  return { compose, site: `${sites.join('\n\n')}\n`, secrets };
}
