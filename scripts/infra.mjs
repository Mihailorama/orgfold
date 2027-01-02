#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { BlockList, isIPv4 } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { stripVTControlCharacters } from 'node:util';
import { companyLogoUrl } from '../config/company-logo.ts';
// One-command infrastructure setup (docs/setup.md, ADR 0032). Components: config/components.json.
//   pnpm run infra [-- <env>]                    questions, then bootstrap, deploy, verify
//   pnpm run infra -- plan [<env>]               (or --dry-run) what would change; changes nothing
//   pnpm run infra -- add <component> [<env>]    ask about one component, then apply
//   pnpm run infra -- verify [<env>] [--org <id>]  health probe + each component's check
//   pnpm run infra -- backup [<env>]             back up Postgres and app objects
//   pnpm run infra -- verify-backup [<env>]      restore Postgres to a scratch copy and verify
//   pnpm run infra -- init-wiki [<env>] < owner.json  create Docmost's first owner over SSH
// Options: --answers <file> (default deploy/setup/<env>.answers.json; <env> default production),
// --yes (no questions: connect secrets from INFRA_<KEY> variables, or KEY=value lines on stdin
// with --secrets-stdin), --rotate <KEY> (repeatable: regenerate a generated secret).
// The answers file holds choices, hosts and URLs, never a secret. The env and pending
// install keys are encrypted through sops on stdin. Nothing prints a value:
// Dry-run plans show key names. SSH: your ssh config and agent (DEPLOY_SSH_CONFIG: another config file).
import {
  docmostMail,
  docmostMailKeys,
  mailSetting,
  solidtimeMail,
  solidtimeMailKeys,
} from './company-mail.mjs';
import { latestRelease } from './registry.mjs';
import { stackConfigRevision } from './stack-revision.mjs';
import { STAFF_WORKSPACE_MIB } from './staff-deploy.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (f) => readFileSync(join(ROOT, f), 'utf8');
export const catalog = JSON.parse(read('config/components.json')).components;
const byId = Object.fromEntries(catalog.map((c) => [c.id, c]));
const models = JSON.parse(read('config/ai-models.json'));
const UPSTREAM = 'ghcr.io/mihailorama/orgfold'; // until a fork has its own release (the repo was saas-agent-starter up to v0.2.0)
const SOPS_PLACEHOLDER = 'age1replace-with-your-public-key';
const LABEL = {
  install: 'install on the server',
  connect: 'connect an existing one',
  skip: 'skip',
};

class InfraError extends Error {}
const die = (msg) => {
  throw new InfraError(msg);
};
const q = (s) => `'${String(s).replaceAll("'", `'\\''`)}'`;

export function parseDotenv(text) {
  return Object.fromEntries(
    text.split('\n').flatMap((l) => {
      const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(l);
      return m ? [[m[1], m[2]]] : [];
    }),
  );
}
const toDotenv = (env) =>
  Object.entries(env)
    .map(([k, v]) => `${k}=${v}\n`)
    .join('');

/**
 * Subscriptions a model can run on (llm-cli, docs/llm-providers.md): the secret that holds the
 * login and the file llm-cli reads it from (infra/llm-cli/config.json). Logins happen on this
 * machine, like any agent's setup: `claude setup-token`, `codex login --device-auth`.
 */
const LOGINS = {
  claude: {
    key: 'LLM_CLI_CLAUDE_TOKEN',
    file: 'claude-1.token',
    prompt: 'Paste the token claude setup-token printed',
  },
  codex: { key: 'LLM_CLI_CODEX_AUTH', file: 'codex-1.auth.json' },
};
const PROVIDER_LABEL = {
  claude_cli: 'Claude CLI subscription (text and structured replies)',
  codex_cli: 'ChatGPT CLI subscription (text and structured replies)',
  anthropic: 'Anthropic API key',
  openai: 'OpenAI API key',
  gemini: 'Google Gemini API key',
  openrouter: 'OpenRouter API key (many vendors)',
};
/** Files the llm-cli image is built from, on the server: it holds vendor CLIs, never published. */
const LLM_CLI_FILES = [
  'services/llm-cli/Dockerfile',
  ...readdirSync(join(ROOT, 'services/llm-cli/src')).map((f) => `services/llm-cli/src/${f}`),
  'infra/llm-cli/config.json',
];
const sourceLlmCliPaths = [
  'services/llm-cli/Dockerfile',
  'services/llm-cli/src',
  'infra/llm-cli/config.json',
];
const llmCliTag = (project, source) =>
  `${project}-llm-cli:${createHash('sha256')
    .update(
      source
        ? execFileSync('git', ['ls-tree', '-r', source, '--', ...sourceLlmCliPaths])
        : LLM_CLI_FILES.map(read).join('\0'),
    )
    .digest('hex')
    .slice(0, 12)}`;

export const modeOf = (a, c) =>
  c.modes.length === 1 ? c.modes[0] : (a.components?.[c.id]?.mode ?? 'skip');

// Connecting a backup bucket also installs the local scheduler and Pushgateway.
const runsLocally = (c, mode) => mode === 'install' || (c.id === 'backups' && mode === 'connect');
const hasBackups = (env) => env.COMPOSE_FILE?.split(':').includes('compose.backup.yaml');

/** Allowed values of the LLM fields, from config/ai-models.json. */
function choices(key, ca) {
  if (key === 'AI_CONTOUR') return Object.keys(models.contours);
  const rows = (models.contours[ca.AI_CONTOUR] ?? []).filter((r) => {
    const p = models.providers[r.provider];
    return r.purposes.includes('project.summary') && p && (p.kind !== 'cli' || p.cli in LOGINS);
  });
  if (key === 'AI_PROJECT_SUMMARY_PROVIDER') return [...new Set(rows.map((r) => r.provider))];
  if (key === 'AI_PROJECT_SUMMARY_MODEL')
    return rows.filter((r) => r.provider === ca.AI_PROJECT_SUMMARY_PROVIDER).map((r) => r.model);
}

/** A connect field; `@apiKey` becomes the chosen provider's <ID>_API_KEY (and <ID>_BASE_URL),
 * the naming config/ai-models.json follows (scripts/infra.test.mjs checks it), or for a
 * subscription its login (LOGINS). */
export function expandField(f, ca) {
  if (f.key !== '@apiKey') return [f];
  const id = String(ca.AI_PROJECT_SUMMARY_PROVIDER ?? '');
  const p = models.providers[id] ?? {};
  if (p.kind === 'cli') {
    const l = LOGINS[p.cli];
    return l
      ? [{ key: l.key, prompt: l.prompt ?? `${p.cli} login`, secret: true, login: p.cli }]
      : [];
  }
  const env = id.toUpperCase();
  return [
    ...(p.baseUrlEnv
      ? [
          {
            key: `${env}_BASE_URL`,
            prompt:
              p.kind === 'local'
                ? 'Base URL of the separate GPU server'
                : 'Base URL of the endpoint',
            validate: '^https?://',
          },
        ]
      : []),
    ...('apiKeyEnv' in p ? [{ ...f, key: `${env}_API_KEY` }] : []),
  ];
}
// ORGFOLD-142: @apiKey depends on the provider selected earlier in the same wizard.
export function* connectionFields(c, ca) {
  for (const field of c.connect ?? []) yield* expandField(field, ca);
}
const fields = (c, ca) => connectionFields(c, ca ?? {});

export function validateAnswers(a, current = {}) {
  const errors = [];
  const need = (ok, msg) => ok || errors.push(msg);
  const name = /^[a-z_][a-z0-9_-]*$/;
  need(/^[a-z0-9][a-z0-9-]*$/.test(a.env ?? ''), 'env: lowercase letters, digits and dashes');
  need(/^[\w.-]+$/.test(a.server?.host ?? ''), 'server.host: an IP, host name or ssh alias');
  need(name.test(a.server?.admin ?? ''), 'server.admin: root, or a user with passwordless sudo');
  need(name.test(a.server?.user ?? ''), 'server.user: name of the deploy user');
  const keep = a.server?.keepPorts;
  need(
    keep === undefined ||
      keep === '' ||
      (typeof keep === 'string' &&
        keep
          .split(' ')
          .every((p) => /^[1-9]\d{0,4}\/(tcp|udp)$/.test(p) && Number.parseInt(p, 10) <= 65535)),
    'server.keepPorts: space-separated public ports, e.g. 51820/udp 8443/tcp',
  );
  need(name.test(a.project ?? ''), 'project: compose project name');
  need(/^([a-z0-9-]+\.)*[a-z0-9-]+$/i.test(a.domain ?? ''), 'domain: e.g. app.example.com');
  need(a.tls === 'internal' || /^[^@\s]+@[^@\s]+$/.test(a.tls ?? ''), 'tls: e-mail or internal');
  need(/^[a-z0-9][\w.:/-]*$/.test(a.images?.repo ?? ''), 'images.repo: registry/owner/name');
  need(
    a.images?.source === undefined || ['server', 'registry'].includes(a.images.source),
    'images.source: server or registry',
  );
  const operators =
    a.operators === undefined && a.components?.langfuse?.mode === 'install'
      ? (current.OPERATOR_EMAILS ?? '')
          .split(',')
          .map((email) => email.trim())
          .join(',')
      : a.operators;
  need(
    operators === undefined ||
      (typeof operators === 'string' && /^[^@\s,]+@[^@\s,]+(,[^@\s,]+@[^@\s,]+)*$/.test(operators)),
    'operators: e-mail addresses, comma-separated',
  );
  need(/^\w[\w.-]*$/.test(a.images?.version ?? ''), 'images.version: a release tag, e.g. v1.0.0');
  need(
    a.product?.logoUrl === undefined || typeof a.product.logoUrl === 'string',
    'product.logoUrl: an HTTPS image URL or an empty string',
  );
  if (a.staffSizing !== undefined) {
    const { seats, peakSessions } = a.staffSizing ?? {};
    need(Number.isSafeInteger(seats) && seats >= 0, 'staffSizing.seats: a non-negative integer');
    need(
      Number.isSafeInteger(peakSessions) && (seats > 0 ? peakSessions >= 1 : peakSessions === 0),
      'staffSizing.peakSessions: a positive integer, or 0 when there are no seats',
    );
  }
  if (modeOf(a, byId.smtp) === 'skip')
    need(Boolean(a.operators), 'operators: name the first operator when deferring SMTP');
  for (const c of catalog) {
    const ca = a.components?.[c.id];
    if (!ca) {
      // Required: a core choice (install or connect), or a connect-only component (mail).
      const required =
        (c.tier === 'core' && c.modes.length > 1) ||
        (c.modes.length === 1 && c.modes[0] === 'connect');
      need(!required, `components.${c.id}: ${c.modes.join('|')}`);
      continue;
    }
    const at = `components.${c.id}`;
    for (const [key, template] of Object.entries(c.install?.env ?? {})) {
      if (/\{(?:hex:\d+|S3_ACCESS_KEY_ID|S3_SECRET_ACCESS_KEY)\}/.test(template))
        need(ca[key] === undefined, `${at}.${key}: a secret, never in answers`);
    }
    if (!c.modes.includes(ca.mode)) {
      errors.push(
        c.modes.length === 1 && c.modes[0] === 'connect'
          ? `${at}: now required, it cannot be ${ca.mode}: run pnpm run infra -- add ${c.id}`
          : `${at}.mode: one of ${c.modes.join(', ')}`,
      );
      continue;
    }
    need(ca.mode === 'skip' || c.available !== false, `${at}: not available yet (docs/TODO.md)`);
    if (c.id === 'ops' && ca.mode === 'install') {
      need(
        a.tls !== 'internal',
        `${at}: the staff sign-in gate needs a publicly trusted HTTPS certificate`,
      );
    }
    if (c.id === 'langfuse' && ca.mode === 'install') {
      need(a.tls !== 'internal', 'Langfuse sign-in needs a publicly trusted HTTPS certificate.');
    }
    for (const r of c.requires?.[ca.mode] ?? []) {
      const [id, mode] = r.split(':');
      need(modeOf(a, byId[id]) === mode, `${at}: ${ca.mode} needs ${id} ${mode}`);
    }
    for (const f of fields(c, ca)) {
      const v = ca[f.key];
      if (f.secret) {
        need(v === undefined, `${at}.${f.key}: a secret, never in answers (use INFRA_${f.key})`);
      } else if (ca.mode === 'connect') {
        need(v !== undefined || f.default !== undefined, `${at}.${f.key}: missing (${f.prompt})`);
        if (v === undefined) continue;
        const allowed = choices(f.key, ca);
        need(!allowed || allowed.includes(v), `${at}.${f.key}: one of ${allowed?.join(', ')}`);
        need(!f.validate || new RegExp(f.validate).test(v), `${at}.${f.key}: ${f.prompt}`);
      }
    }
  }
  for (const id of Object.keys(a.components ?? {}))
    need(byId[id], `components.${id}: unknown (config/components.json)`);
  return errors;
}

function sameSolidtimeInstance(mode, url, current, rendered) {
  if (mode !== modesOf(current.STACK_MODES).solidtime) return false;
  if (mode === 'install') {
    return ['DEPLOY_HOST', 'DEPLOY_PATH', 'SOLIDTIME_URL'].every(
      (key) => current[key] === rendered[key],
    );
  }
  const origin = URL.parse(url ?? '')?.origin;
  return Boolean(origin && origin === URL.parse(current.SOLIDTIME_URL ?? '')?.origin);
}

function sameDbhubInstance(mode, url, current) {
  if (mode !== 'connect' || modesOf(current.STACK_MODES).dbhub !== 'connect') return false;
  const origin = URL.parse(url ?? '')?.origin;
  return Boolean(origin && origin === URL.parse(current.DBHUB_URL ?? '')?.origin);
}

function changedLangfuseHost(ca, current) {
  return (
    modesOf(current.STACK_MODES).langfuse !== 'connect' ||
    ca.LANGFUSE_HOST !== current.LANGFUSE_HOST
  );
}

function changedBackupHost(ca, current) {
  return (
    ca.BACKUP_S3_ENDPOINT !== current.BACKUP_S3_ENDPOINT ||
    String(ca.BACKUP_S3_HTTPS_PORT ?? '443') !== current.BACKUP_S3_HTTPS_PORT
  );
}

/** @param {{ HTTPS_PORT?: string }} env */
const httpsPort = (env) => env.HTTPS_PORT || '443';

/** The env file for the answers. Generated secrets are kept from `current` unless rotated. */
export function render(a, current = {}, { rotate = [], secrets = {}, previous, source } = {}) {
  const port = httpsPort(current);
  const vars = {
    ...a.server,
    domain: a.domain,
    httpsPort: port === '443' ? '' : `:${port}`,
    project: a.project,
    repo: a.images.repo,
    tls: a.tls,
  };
  const env = {};
  const generated = [];
  const missing = [];
  const invalid = [];
  const expand = (t) =>
    t.replace(/\{(?:hex:(\d+)|(\w+))\}/g, (_, n, k) =>
      n ? randomBytes(Number(n)).toString('hex') : (vars[k] ?? env[k] ?? ''),
    );
  const owned = new Set();
  const profiles = [];
  for (const c of catalog) {
    const mode = modeOf(a, c);
    // ORGFOLD-98: leave manually managed overlays alone until the operator opts in.
    if (c.id === 'backups' && mode === 'skip' && modesOf(current.STACK_MODES).backups !== 'connect')
      continue;
    // Keep hand-managed worker credentials until the wizard takes over.
    if (
      c.id === 'langfuse' &&
      mode === 'skip' &&
      !a.components?.langfuse &&
      !['install', 'connect'].includes(modesOf(current.STACK_MODES).langfuse)
    )
      continue;
    for (const k of [...Object.keys(c.install?.env ?? {}), ...(c.keys ?? [])]) owned.add(k);
    const ca = a.components?.[c.id] ?? {};
    for (const f of fields(c, ca)) owned.add(f.key);
    if (mode === 'connect' && c.connectProxy) {
      env[c.install.site] = expand(c.install.env[c.install.site]);
    }
    if (runsLocally(c, mode) && c.install) {
      if (c.install.profile) profiles.push(c.install.profile);
      // A value generated while this component was installed survives re-runs.
      const keep = !previous || modeOf(previous, c) === 'install';
      for (const [k, t] of Object.entries(c.install.env ?? {})) {
        if (!t.includes('{hex:')) env[k] = expand(t);
        else {
          generated.push(k);
          const retain = c.install.retain?.includes(k);
          env[k] = (keep || retain) && current[k] && !rotate.includes(k) ? current[k] : expand(t);
        }
      }
    } else {
      // Retained keys unlock data on disk after disabling and re-enabling a component.
      for (const k of c.install?.retain ?? []) if (current[k]) env[k] = current[k];
    }
    if (c.id === 'backups') {
      if (current.COMPOSE_FILE) {
        const files = current.COMPOSE_FILE.split(':').filter(
          (file) => file !== 'compose.backup.yaml',
        );
        if (mode === 'connect') files.splice(1, 0, 'compose.backup.yaml');
        if (files.length > 1 || files[0] !== 'compose.yaml') env.COMPOSE_FILE = files.join(':');
      }
      if (mode === 'connect') {
        if (hasBackups(current) && !current.BACKUP_ENCRYPTION_PASSPHRASE)
          invalid.push('BACKUP_ENCRYPTION_PASSPHRASE');
        env.BACKUP_APP_S3_ENDPOINT ||= `https://s3.${env.S3_REGION}.amazonaws.com`;
      }
    }
    const settings =
      (c.id === 'backups' && changedBackupHost(ca, current)) ||
      (c.id === 'langfuse' && changedLangfuseHost(ca, current)) ||
      (c.id === 'solidtime' && !sameSolidtimeInstance(mode, ca.SOLIDTIME_URL, current, env)) ||
      (c.id === 'dbhub' && !sameDbhubInstance(mode, ca.DBHUB_URL, current))
        ? {}
        : current;
    // Settings of the component set by hand (`keys`, e.g. VAULT_ADMIN_TOKEN) stay while it is on.
    if (mode !== 'skip') for (const k of c.keys ?? []) if (k in settings) env[k] = settings[k];
    if (mode !== 'connect') continue;
    for (const f of fields(c, ca)) {
      if (f.answerOnly) continue;
      let v = f.secret
        ? (secrets[f.key] ?? settings[f.key])
        : (ca[f.key] ?? (f.default === undefined ? undefined : expand(f.default)));
      if (c.id === 's3' && f.key === 'S3_PUBLIC_ORIGIN') {
        // A managed S3 endpoint can include a path. CSP needs its origin, while the signer
        // must still receive the full endpoint. Keep accepting existing answers files.
        const endpoint = v || env.S3_PUBLIC_ENDPOINT;
        const parsed = endpoint ? URL.parse(endpoint) : null;
        if (endpoint && parsed?.protocol !== 'https:') {
          invalid.push(f.key);
          continue;
        }
        v = parsed ? parsed.origin : '';
      }
      if (v === undefined) missing.push(f.key);
      else if (
        f.validate &&
        !new RegExp(f.validate).test(f.key === 'SMTP_URL' ? mailSetting(v) : v)
      )
        invalid.push(f.key);
      else env[f.key] = v;
    }
  }
  // A model set here (`add llm`, --yes) also runs the stack console's agent, when the registry
  // allows it there. Usually the operator connects it in the console instead (docs/admin.md).
  owned.add('AI_STACK_PLAN_PROVIDER').add('AI_STACK_PLAN_MODEL');
  for (const l of Object.values(LOGINS)) owned.add(l.key);
  const llm = a.components?.llm ?? {};
  if (modeOf(a, byId.llm) === 'connect') {
    const [provider, model] = [llm.AI_PROJECT_SUMMARY_PROVIDER, llm.AI_PROJECT_SUMMARY_MODEL];
    const row = (models.contours[llm.AI_CONTOUR] ?? []).find(
      (r) => r.provider === provider && r.model === model,
    );
    if (row?.purposes.includes('stack.plan')) {
      env.AI_STACK_PLAN_PROVIDER = provider;
      env.AI_STACK_PLAN_MODEL = model;
    }
  }
  // llm-cli always runs: the console's first step signs in to a Claude or ChatGPT subscription
  // there (its image holds vendor CLIs, so it is built on the server, never published).
  profiles.push('llm-cli');
  generated.push('LLM_CLI_TOKEN');
  owned.add('LLM_CLI_TOKEN');
  const formerHermesAdminKey = !current.LLM_CLI_HERMES_TOKEN;
  const keepToken =
    current.LLM_CLI_TOKEN && !rotate.includes('LLM_CLI_TOKEN') && !formerHermesAdminKey;
  env.LLM_CLI_TOKEN = keepToken ? current.LLM_CLI_TOKEN : randomBytes(32).toString('hex');
  generated.push('LLM_CLI_HERMES_TOKEN');
  owned.add('LLM_CLI_HERMES_TOKEN');
  env.LLM_CLI_HERMES_TOKEN = current.LLM_CLI_HERMES_TOKEN || randomBytes(32).toString('hex');
  env.IMAGE_LLM_CLI = llmCliTag(a.project, source);
  // The worker refuses every model without a contour; the console's choice needs one too.
  env.AI_CONTOUR ||= Object.keys(models.contours)[0];
  // The operator console's admins (docs/admin.md), asked at setup.
  if (a.operators) {
    owned.add('OPERATOR_EMAILS');
    env.OPERATOR_EMAILS = a.operators;
  }
  // Computed here, last: a value kept from `keys` must not move it (a re-run rewrites nothing).
  delete env.COMPOSE_PROFILES;
  env.COMPOSE_PROFILES = profiles.join(',');
  // How each component runs, for the console's stack page (routes/admin-stack.ts); no secrets.
  delete env.STACK_MODES;
  env.STACK_MODES = catalog
    .filter((c) => c.available !== false)
    .map((c) => `${c.id}:${modeOf(a, c)}`)
    .join(',');
  // The answers own APP_NAME only once they name the product; a hand-set one stays until then.
  if (a.product?.name) {
    owned.add('APP_NAME');
    env.APP_NAME = a.product.name;
  }
  if (a.product?.logoUrl !== undefined) {
    owned.add('APP_LOGO_URL');
    if (a.product.logoUrl) env.APP_LOGO_URL = a.product.logoUrl;
    else delete env.APP_LOGO_URL;
  }
  for (const key of [...solidtimeMailKeys, ...docmostMailKeys]) owned.add(key);
  // Keys no component owns (added by hand with `sops edit`) stay as they are.
  for (const [k, v] of Object.entries(current)) if (!owned.has(k)) env[k] = v;
  // The app's public address (API, SSO issuer of every tool) carries a custom HTTPS port. An
  // address written here follows the domain; any other one was set by hand and stays.
  if (
    port !== '443' &&
    (!env.BETTER_AUTH_URL || env.BETTER_AUTH_URL === `https://${current.APP_DOMAIN}:${port}`)
  )
    env.BETTER_AUTH_URL = `https://${a.domain}:${port}`;
  try {
    solidtimeMail(env);
    docmostMail(env);
  } catch (error) {
    invalid.push(error.message);
  }
  if (
    env.APP_LOGO_URL &&
    !companyLogoUrl(
      env.APP_LOGO_URL,
      env.S3_PUBLIC_ORIGIN,
      env.BETTER_AUTH_URL || `https://${env.APP_DOMAIN}`,
    )
  )
    invalid.push('APP_LOGO_URL');
  if (modeOf(a, byId.linear) === 'connect') {
    env.LINEAR_PREVIOUS_TRACKER =
      (current.TRACKER === 'linear' ? current.LINEAR_PREVIOUS_TRACKER : current.TRACKER) || 'plane';
    env.TRACKER = 'linear';
  } else if (current.TRACKER === 'linear') {
    if (current.LINEAR_PREVIOUS_TRACKER || previous?.components?.linear?.mode === 'connect') {
      env.TRACKER = current.LINEAR_PREVIOUS_TRACKER || 'plane';
    } else {
      for (const { key } of byId.linear.connect) if (key in current) env[key] = current[key];
    }
  }
  if (env.HERMES_LLM_API_KEY && env.HERMES_LLM_API_KEY === current.LLM_CLI_TOKEN) {
    delete env.HERMES_LLM_API_KEY;
  }
  // compose interpolates `$` in .env, and one line holds one value
  for (const [k, v] of Object.entries(env)) if (/[$\n\r]/.test(v)) invalid.push(k);
  return { env, generated, missing, invalid };
}

/** --rotate only for keys something re-applies (install.rotate in config/components.json). */
export function rotateErrors(keys) {
  const ok = catalog.flatMap((c) => c.install?.rotate ?? []);
  return keys
    .filter((k) => !ok.includes(k))
    .map(
      (k) =>
        `--rotate ${k}: nothing re-applies it on the server (rotatable: ${ok.join(', ')}; docs/setup.md)`,
    );
}

/** A missing env file while state exists elsewhere must not mint new live secrets. */
export function freshEnvError({ envExists, savedAnswers, serverHasEnv, envFile }) {
  if (envExists || !(savedAnswers || serverHasEnv)) return undefined;
  const where = serverHasEnv ? 'the server already runs this environment' : 'its answers exist';
  return `${envFile} is missing but ${where}. A new one would replace the live secrets (database
  passwords, auth secret). Restore it from git or a backup (and the age key), or rebuild it from the
  vault item, then run again.`;
}

const ramOf = (a) =>
  catalog.reduce(
    (sum, c) => sum + (runsLocally(c, modeOf(a, c)) ? (c.install?.ramMiB ?? 0) : 0),
    0,
  ) + byId['llm-cli'].install.ramMiB; // always on: subscription sign-ins (render)

function configuredStaffSeats(env) {
  if (!env.STAFF_AGENT_DOMAIN || !env.STAFF_AGENT_SEATS) return 0;
  try {
    return Object.keys(JSON.parse(env.STAFF_AGENT_SEATS)?.seats ?? {}).length;
  } catch {
    die('invalid STAFF_AGENT_SEATS in the encrypted environment');
  }
}

/** The plan: profiles and env KEY NAMES added (+), changed (~), removed (-), and RAM. */
export function plan({
  a,
  current,
  next,
  generated,
  missing = [],
  serverMiB,
  serverVcpus,
  release,
}) {
  const diff = (before, after) => [
    ...Object.keys(after).flatMap((k) =>
      !(k in before) ? [`+ ${k}`] : before[k] !== after[k] ? [`~ ${k}`] : [],
    ),
    ...Object.keys(before)
      .filter((k) => !(k in after))
      .map((k) => `- ${k}`),
  ];
  const list = (v) => (v ?? '').split(',').filter(Boolean);
  const [was, now] = [list(current.COMPOSE_PROFILES), list(next.COMPOSE_PROFILES)];
  const profiles = [
    ...now.filter((p) => !was.includes(p)).map((p) => `+ ${p}`),
    ...was.filter((p) => !now.includes(p)).map((p) => `- ${p}`),
  ];
  const keys = diff(current, next).map((l) =>
    generated.includes(l.slice(2)) && l[0] !== '-' ? `${l} (generated)` : l,
  );
  return [
    `Plan for ${a.env}: ${a.server.user}@${a.server.host}, https://${a.domain}, ${a.images.repo} ${release ?? a.images.version}${a.images.version === 'latest' ? ' (latest)' : ''}`,
    ...(a.server.keepPorts ? [`  Extra public ports: ${a.server.keepPorts}`] : []),
    `  components: ${catalog
      .filter((c) => c.available !== false)
      .map((c) => `${c.id} ${modeOf(a, c)}`)
      .join(', ')}`,
    `  profiles: ${profiles.join(', ') || 'no change'}`,
    `  env keys: ${keys.filter((l) => !l.endsWith('COMPOSE_PROFILES')).join(', ') || 'no change'}`,
    ...(missing.length
      ? [`  missing secrets: ${missing.map((k) => `INFRA_${k}`).join(', ')}`]
      : []),
    ...capacityLines({ a, next, serverMiB, serverVcpus, technical: true }),
  ].join('\n');
}

function capacityLines({ a, next, serverMiB, serverVcpus, technical }) {
  const gib = (m) => `${(m / 1024).toFixed(1)} GiB`;
  const ram = ramOf(a);
  const seats = Math.max(a.staffSizing?.seats ?? 0, configuredStaffSeats(next));
  const label = technical
    ? `${seats ? 'Business stack RAM budget' : 'RAM budget'} (mem_limit):`
    : 'Memory budget for Orgfold';
  const lines = [
    `  ${label} ${gib(ram)}${serverMiB ? ` of ${gib(serverMiB)} on the server` : technical ? ', server RAM unknown' : ''}`,
  ];
  // Limits are ceilings (idle use is about a third, docs/STACK.md), so this advises, never stops.
  if (serverMiB && ram > serverMiB * 0.9)
    lines.push(
      '  NOTE: the limits add up to more than 90 % of the server. It starts, but under load or with',
      '  more components later a bigger server is recommended: resize it at your provider (data stays),',
      '  or run heavy components on a second server and connect them.',
    );
  if (seats) {
    const peak = a.staffSizing?.peakSessions || seats;
    const sessionMiB = seats * STAFF_WORKSPACE_MIB;
    const sessionVcpus = Math.max(2, peak);
    const sharedVcpus = sessionVcpus + 2;
    const recommendedGiB = (mib) => Math.ceil(mib / 0.9 / 1024);
    lines.push(
      `  Agent sessions: ${seats} staff workspaces, ${peak} simultaneous sessions at peak.`,
      `  Separate session host: ${recommendedGiB(sessionMiB)} GiB RAM, ${sessionVcpus} vCPU to start.`,
      `  Shared host: ${recommendedGiB(ram + sessionMiB)} GiB RAM, ${sharedVcpus} vCPU to start${serverVcpus ? ` (${serverVcpus} vCPU detected)` : ' (server CPU unknown)'}.`,
      '  Conservative planning estimate. Check CPU, memory and disk I/O under the expected load.',
      '  A separate CPU session host protects the site, database and CRM, including with provider APIs.',
      '  Size GPU inference separately if you host the model yourself. This plan only estimates session hosting.',
    );
    if (serverMiB && ram + sessionMiB > serverMiB * 0.9)
      lines.push('  Insufficient shared-host RAM headroom at these container limits.');
    if (serverVcpus && sharedVcpus > serverVcpus)
      lines.push('  Insufficient shared-host CPU headroom for the estimated concurrency.');
    if (peak > seats)
      lines.push(
        '  Concurrent sessions in the same workspace share its memory limit. Test for restarts under load.',
      );
  }
  return lines;
}

// ORGFOLD-145: show what the installer will do before it changes the server.
export function installationReview({ a, current, next, serverMiB, serverVcpus, dnsWarning }) {
  const updating = Boolean(current.DEPLOY_HOST);
  const components = catalog.filter((c) => c.available !== false);
  const installed = components
    .filter((c) => modeOf(a, c) === 'install')
    .map((c) => (c.id === 'core' ? 'Orgfold web app and background services' : c.title));
  const connected = components.filter((c) => modeOf(a, c) === 'connect').map((c) => c.title);
  const previous = modesOf(current.STACK_MODES);
  const removed = components
    .filter((c) => previous[c.id] && previous[c.id] !== 'skip' && modeOf(a, c) === 'skip')
    .map((c) => c.title);
  return [
    updating ? 'Review Orgfold setup changes' : 'Review your Orgfold installation',
    `  App name     ${stripVTControlCharacters(next.APP_NAME ?? 'Orgfold').replace(/\s+/g, ' ')}`,
    `  Server       ${a.server.host}`,
    `  Web address  https://${a.domain}`,
    `  HTTPS        ${a.tls === 'internal' ? 'Private certificate' : 'Public certificate'}`,
    ...(a.operators ? [`  Admin email  ${a.operators.split(',').join(', ')}`] : []),
    '',
    updating ? 'Will run on this server' : 'Will be installed on this server',
    ...installed.map((title) => `  • ${title}`),
    '  • Tools for connecting AI subscriptions later',
    ...(connected.length
      ? ['', 'Will use your existing services', ...connected.map((title) => `  • ${title}`)]
      : []),
    ...(removed.length
      ? ['', 'Will stop using these services', ...removed.map((title) => `  • ${title}`)]
      : []),
    '',
    ...(modeOf(a, byId.smtp) === 'skip'
      ? [
          updating
            ? 'Email is deferred. You can sign in with a passkey you already added.'
            : 'Email is deferred. First sign-in uses a one-time link in this terminal.',
          'Team invitations become available after you connect email.',
        ]
      : ['Your email provider will send sign-in codes and team invitations.']),
    'Setup configures the firewall for SSH and web traffic. It disables SSH',
    'password sign-in after it verifies that your key works.',
    ...(a.server.keepPorts ? [`Extra public ports: ${a.server.keepPorts}`] : []),
    ...(dnsWarning
      ? ['This private address needs name resolution or a tunnel on devices that use it.']
      : []),
    ...capacityLines({ a, next, serverMiB, serverVcpus, technical: false }),
  ].join('\n');
}

// --- side effects: sops, ssh, dns -------------------------------------------------------------

const sshArgs = () => (process.env.DEPLOY_SSH_CONFIG ? ['-F', process.env.DEPLOY_SSH_CONFIG] : []);
function ssh(dest, command, { input, capture = false, timeout = 10 } = {}) {
  const out = capture ? 'pipe' : 'inherit';
  return spawnSync(
    'ssh',
    [...sshArgs(), '-o', 'BatchMode=yes', '-o', `ConnectTimeout=${timeout}`, dest, command],
    { input, encoding: 'utf8', stdio: [input === undefined ? 'ignore' : 'pipe', out, out] },
  );
}

function decrypt(file) {
  if (!existsSync(file)) return {};
  const r = spawnSync(
    'sops',
    ['decrypt', '--input-type', 'dotenv', '--output-type', 'dotenv', file],
    {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit'],
    },
  );
  if (r.status !== 0) die(`cannot decrypt ${file} (age key: SOPS_AGE_KEY_FILE)`);
  return parseDotenv(r.stdout);
}

function encrypt(file, env, rulesPath = file) {
  const to = process.env.SOPS_AGE_RECIPIENTS; // else the creation rule in .sops.yaml
  const keys = ['--filename-override', rulesPath, ...(to ? ['--age', to] : [])];
  const args = [
    ...(to ? ['--config', '/dev/null'] : []), // global flag: before the subcommand
    'encrypt',
    ...keys,
    ...['--input-type', 'dotenv', '--output-type', 'dotenv'],
  ];
  const r = spawnSync('sops', args, {
    // no file: sops reads stdin
    input: toDotenv(env),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'inherit'],
  });
  if (r.status !== 0) die('sops encrypt failed');
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, r.stdout);
}

function preflight(interactive) {
  for (const [tool, flag] of [
    ['ssh', '-V'],
    ['sops', '--version'],
    ['age-keygen', '--version'],
  ]) {
    if (spawnSync(tool, [flag], { stdio: 'ignore' }).error) {
      die(`${tool} not found: brew install ${tool === 'ssh' ? 'openssh' : tool.split('-')[0]}`);
    }
  }
  const fallback = join(homedir(), '.config/sops/age/keys.txt'); // sops' path on Linux, not macOS
  if (!process.env.SOPS_AGE_KEY_FILE && existsSync(fallback))
    process.env.SOPS_AGE_KEY_FILE = fallback;
  if (process.env.SOPS_AGE_RECIPIENTS || !read('.sops.yaml').includes(SOPS_PLACEHOLDER)) return;
  if (!interactive)
    die(
      '.sops.yaml has no age public key yet: run `pnpm run infra` once, or set SOPS_AGE_RECIPIENTS',
    );
  return () => prepareEncryption(fallback);
}

function prepareEncryption(fallback) {
  const keyFile = process.env.SOPS_AGE_KEY_FILE ?? fallback;
  if (!existsSync(keyFile)) {
    mkdirSync(dirname(keyFile), { recursive: true, mode: 0o700 });
    execFileSync('age-keygen', ['-o', keyFile], { stdio: 'ignore' });
  }
  const pub = execFileSync('age-keygen', ['-y', keyFile], { encoding: 'utf8' }).trim();
  writeFileSync(join(ROOT, '.sops.yaml'), read('.sops.yaml').replace(SOPS_PLACEHOLDER, pub));
  process.env.SOPS_AGE_KEY_FILE = keyFile;
  console.log(`\n  Your age key: ${keyFile} (public ${pub}, now in .sops.yaml).
  BACK IT UP NOW (password manager or offline): without it nobody can decrypt deploy/env/,
  and every secret of this environment is lost. Add export SOPS_AGE_KEY_FILE=${keyFile}
  to your shell profile.\n`);
}

const sshG = (host) =>
  spawnSync('ssh', [...sshArgs(), '-G', host], { encoding: 'utf8' }).stdout ?? '';

/** Addresses of a host as ssh would reach it (aliases resolved by `ssh -G`). */
async function addresses(host) {
  const name = /^hostname (.+)$/m.exec(sshG(host))?.[1] ?? host;
  return (await lookup(name, { all: true }).catch(() => [])).map((x) => x.address);
}

/** ORGFOLD-130: a preview address is unambiguous only for a single public IPv4 target. */
const nonPublicIpv4 = new BlockList();
for (const cidr of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]) {
  const [network, prefix] = cidr.split('/');
  nonPublicIpv4.addSubnet(network, Number(prefix));
}

export function previewAddress(ips) {
  const [ip] = ips;
  if (ips.length !== 1 || !isIPv4(ip) || nonPublicIpv4.check(ip)) return;
  return `${ip.replaceAll('.', '-')}.sslip.io`;
}

async function checkDns(a, env) {
  const server = await addresses(a.server.host);
  const sites = catalog
    .filter(
      (c) =>
        c.install?.site &&
        (modeOf(a, c) === 'install' || (modeOf(a, c) === 'connect' && c.connectProxy)),
    )
    .map((c) => new URL(env[c.install.site]).hostname);
  const wrong = [];
  for (const name of [a.domain, ...sites]) {
    const got = await addresses(name);
    if (!got.some((x) => server.includes(x)))
      wrong.push(`${name} -> ${got.join(' ') || 'nothing'}`);
  }
  if (!wrong.length) return;
  const msg = `DNS does not point at the server (${server.join(' ')}): ${wrong.join('; ')}`;
  if (a.tls === 'internal') return msg;
  die(`${msg}. Add A/AAAA records, wait for them to resolve, run again.`);
}

async function bootstrap(a, env, interactive) {
  const admin = `${a.server.admin}@${a.server.host}`;
  const deploy = env.DEPLOY_HOST;
  const port = /^port (\d+)$/m.exec(sshG(a.server.host))?.[1] ?? '';
  const step = (name, approved = '') => {
    const sh = a.server.admin === 'root' ? 'sh -s' : 'sudo -n sh -s';
    const vars = `STEP=${name}\nDEPLOY_USER=${q(a.server.user)}\nDEPLOY_PATH=${q(env.DEPLOY_PATH)}\nCLIENT_SSH_PORT=${q(port)}\nKEEP_PORTS=${q(a.server.keepPorts ?? '')}\nPROVIDER_AGENTS_APPROVED=${q(approved)}\nDOCKER_PUBLIC_GUARD=${q(read('deploy/setup/docker-public-guard.sh'))}\nDOCKER_PUBLIC_GUARD_DOCKER=${q(read('deploy/setup/docker-public-guard.conf'))}\n`;
    const r = ssh(admin, sh, { input: vars + read('deploy/setup/bootstrap.sh') });
    if (r.status !== 0) die(`bootstrap (${name}) failed on ${admin}; fix it and run again`);
  };
  const probe = ssh(admin, 'true', { capture: true });
  if (probe.status !== 0) {
    if (/Host key verification failed|IDENTIFICATION HAS CHANGED/.test(probe.stderr ?? '')) {
      die(`${a.server.host}: unknown or changed host key. Compare its fingerprint with the one your
  provider shows, then \`ssh ${admin}\` once and accept it. Host keys are never skipped.`);
    }
    if (!interactive) die(`no key login as ${admin}: run ssh-copy-id ${admin} once`);
    console.log(`SSH will ask for the server password for ${admin}.
Orgfold will add your public key for future connections.`);
    if (spawnSync('ssh-copy-id', [...sshArgs(), admin], { stdio: 'inherit' }).status !== 0) {
      die('ssh-copy-id failed (no key yet? ssh-keygen -t ed25519)');
    }
  }
  console.log(`bootstrap ${admin}`);
  step('base');
  // Password login goes off only once the deploy user's key login works.
  if (ssh(deploy, 'docker info --format "  docker {{.ServerVersion}} as $(id -un)"').status !== 0) {
    die(`no key login as ${deploy} with Docker access; password login left on`);
  }
  step('harden'); // checks the effective sshd config itself (sshd -T)
  const agents = ssh(admin, a.server.admin === 'root' ? 'sh -s' : 'sudo -n sh -s', {
    input: `STEP=provider-agents\n${read('deploy/setup/bootstrap.sh')}`,
    capture: true,
  });
  if (agents.status !== 0) die('Could not inspect provider guest agents');
  const packages = agents.stdout.trim();
  if (packages) {
    console.warn(`Provider management packages found: ${packages.split('\n').join(', ')}.`);
    if (
      interactive &&
      ok(
        await p.confirm({
          message:
            'Remove these provider agents? Hosting recovery, monitoring or network management may stop working.',
          initialValue: false,
        }),
      )
    )
      step('remove-provider-agents', packages);
  }
}

function serverCapacity(a, env) {
  const admin = `${a.server.admin}@${a.server.host}`;
  for (const dest of new Set([env.DEPLOY_HOST, admin])) {
    const r = ssh(dest, "awk '/MemTotal/ { print int($2 / 1024) }' /proc/meminfo; nproc || true", {
      capture: true,
      timeout: 5,
    });
    if (r.status !== 0) continue;
    const [serverMiB, serverVcpus] = r.stdout.trim().split(/\s+/).map(Number);
    return { serverMiB, serverVcpus };
  }
  return {};
}

/** Build the llm-cli image on the target. Deployment applies managed logins under its lock. */
function llmCli(env, source) {
  const tag = env.IMAGE_LLM_CLI;
  const on = (cmd, opts) => ssh(env.DEPLOY_HOST, `cd ${q(env.DEPLOY_PATH)} && ${cmd}`, opts);
  if (on(`docker image inspect ${q(tag)} >/dev/null 2>&1`, { capture: true }).status !== 0) {
    console.log(`  building ${tag} on the server (vendor CLIs from npm, never published)`);
    const tar = source
      ? spawnSync('git', ['archive', '--format=tar', source, ...sourceLlmCliPaths], {
          maxBuffer: 1 << 28,
        })
      : spawnSync('tar', ['-c', '-C', ROOT, ...LLM_CLI_FILES], { maxBuffer: 1 << 28 });
    if (tar.status !== 0) die('tar of services/llm-cli failed');
    const r = on(`docker build -q -t ${q(tag)} -f services/llm-cli/Dockerfile -`, {
      input: tar.stdout,
    });
    if (r.status !== 0) die('building llm-cli on the server failed; run again');
  }
}

/** A subscription login on this machine, as each vendor's CLI does it (pinned like the image). */
function login(cli) {
  const version = (arg) =>
    new RegExp(`ARG ${arg}=(\\S+)`).exec(read('services/llm-cli/Dockerfile'))?.[1];
  const run = (bin, pkg, args, env) => {
    const local = spawnSync(bin, ['--version'], { stdio: 'ignore' }).status === 0;
    const [cmd, argv] = local ? [bin, args] : ['npx', ['-y', pkg, ...args]];
    return spawnSync(cmd, argv, { stdio: 'inherit', env: { ...process.env, ...env } }).status;
  };
  if (cli === 'claude') {
    console.log('Claude opens a sign-in page, then prints a token. Copy it, paste it below.');
    run('claude', `@anthropic-ai/claude-code@${version('CLAUDE_CODE_VERSION')}`, ['setup-token']);
    return undefined; // the token is pasted at the prompt that follows
  }
  // Codex: a device-code sign-in into a throwaway CODEX_HOME, so your own login is untouched.
  const home = mkdtempSync(join(tmpdir(), 'codex-login-'));
  try {
    const status = run(
      'codex',
      `@openai/codex@${version('CODEX_VERSION')}`,
      ['login', '--device-auth'],
      {
        CODEX_HOME: home,
      },
    );
    if (status !== 0 || !existsSync(join(home, 'auth.json'))) die('codex login did not finish');
    return readFileSync(join(home, 'auth.json')).toString('base64');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

function verify(a, env, { org, mail }) {
  const at = (cmd, input) =>
    ssh(env.DEPLOY_HOST, `cd ${q(env.DEPLOY_PATH)} && ${cmd}`, { capture: true, input });
  const port = httpsPort(env);
  const ca = env.CADDY_TLS === 'internal' ? '--cacert .caddy-root.crt' : '';
  const checks = [
    [
      'health',
      `curl -fsS -o /dev/null --max-time 10 ${ca} --resolve ${q(`${a.domain}:${port}:127.0.0.1`)} https://${a.domain}:${port}/api/auth/ok`,
    ],
  ];
  for (const c of catalog) {
    const mode = modeOf(a, c);
    const cmd =
      typeof c.verify === 'string' ? (mode === 'skip' ? null : c.verify) : c.verify?.[mode];
    if (!cmd) continue;
    if (c.id === 'smtp' && !mail)
      console.log('  skipped smtp       no test mail (--mail sends one)');
    else checks.push([c.id, c.id === 'llm' && org ? `${cmd} ${q(org)}` : cmd]);
  }
  let failed = 0;
  for (const [id, cmd] of checks) {
    // A component added later keeps the running images. Send the probe from this checkout.
    const probe = {
      tawk: 'apps/api/src/tawk-selfcheck.ts',
      langfuse: 'services/worker-py/worker/selfcheck.py',
    }[id];
    const input = probe && read(probe);
    const r = at(cmd, input);
    const last = `${r.stdout}${r.stderr}`.trim().split('\n').at(-1)?.slice(0, 160) ?? '';
    const state = r.status === 0 ? 'ok' : r.status === 3 && id !== 'smtp' ? 'skipped' : 'FAILED';
    if (state === 'FAILED') failed++;
    console.log(
      `  ${state.padEnd(7)} ${id.padEnd(10)} ${state === 'ok' && id !== 'health' ? '' : last}`,
    );
  }
  if (failed) die(`${failed} check(s) failed`);
}

export const fingerprint = (v) => createHash('sha256').update(v).digest('hex').slice(0, 16);

/** Generated values not yet in the vault item app/<env>; a.vaultPushed keeps fingerprints only. */
function vaultPush(a, env, generated) {
  a.vaultPushed ??= {};
  const pending = generated.filter(
    (k) => k !== 'BACKUP_ENCRYPTION_PASSPHRASE' && a.vaultPushed[k] !== fingerprint(env[k]),
  );
  if (!pending.length) return;
  if (spawnSync('node', ['scripts/vault.mjs', 'status'], { stdio: 'ignore' }).status !== 0) {
    console.log(`  vault: not unlocked (node scripts/vault.mjs unlock); ${pending.length} values
  not saved there yet, the next run saves them`);
    return;
  }
  for (const k of pending) {
    const cmd = a.vaultPushed[k] ? 'replace' : 'put';
    const r = spawnSync('node', ['scripts/vault.mjs', cmd, `app/${a.env}`, k], {
      input: env[k],
      stdio: ['pipe', 'inherit', 'inherit'],
    });
    if (r.status === 0) a.vaultPushed[k] = fingerprint(env[k]);
  }
}

async function ask(a, current, secrets, only, approvedPlan) {
  const p = await import('@clack/prompts');
  const setup = !only && !approvedPlan;
  const cancellation = 'Cancelled. Your server and saved setup settings were left as they were.';
  const ok = (v) => {
    if (!p.isCancel(v)) return v;
    p.cancel(cancellation);
    process.exit(1);
  };
  const check = (re) => (v) =>
    re && !new RegExp(re).test(v ?? '') ? 'does not look right' : undefined;
  const text = async (message, initialValue, re) =>
    ok(await p.text({ message, initialValue, validate: check(re) }));
  const textDefault = async (message, defaultValue, re) =>
    ok(
      await p.text({
        message,
        defaultValue,
        placeholder: defaultValue,
        validate: (value) => check(re)(value || defaultValue),
      }),
    );
  p.intro(setup ? 'Set up Orgfold' : `Update Orgfold on ${a.env}`);
  if (setup)
    p.log.info('Choose where Orgfold will run. You can review your answers before installing.');
  // Setup asks only the base (product, server, domain, mail, where data lives); every other
  // component comes later through `add <component>` (the action the stack console calls).
  const askable = catalog.filter(
    (c) => c.available !== false && (c.modes.length > 1 || c.modes[0] === 'connect'),
  );
  const component = async (c) => {
    a.components[c.id] ??= {};
    const ca = a.components[c.id];
    const options = c.modes.map((m) => ({ value: m, label: c.labels?.[m] ?? LABEL[m] }));
    const initialValue = ca.mode ?? c.modes[0];
    const message = c.ask ? `${c.ask} (${c.description})` : `${c.id}: ${c.description}`;
    if (c.modes.length === 1) {
      p.log.step(message);
      ca.mode = c.modes[0];
    } else ca.mode = ok(await p.select({ message, options, initialValue }));
    if (ca.mode !== 'connect') return;
    if (only && c.offers?.length) p.log.info(offersText(c.offers));
    for (const f of connectionFields(c, ca)) {
      if (!f.secret) {
        const list = choices(f.key, ca);
        const label = (value) => ({ value, label: PROVIDER_LABEL[value] ?? value });
        const initial = ca[f.key] ?? f.default?.replace(/\{(\w+)\}/g, (_, k) => ca[k] ?? '');
        ca[f.key] = list
          ? ok(
              await p.select({
                message: f.prompt,
                options: list.map(label),
                initialValue: list.includes(ca[f.key]) ? ca[f.key] : list[0],
              }),
            )
          : await text(
              setup && f.key === 'MAIL_FROM'
                ? 'Email address your team will see as the sender'
                : f.prompt,
              initial,
              f.validate,
            );
      } else if (
        secrets[f.key] === undefined &&
        (!current[f.key] ||
          (c.id === 'backups' && changedBackupHost(ca, current)) ||
          (c.id === 'langfuse' && changedLangfuseHost(ca, current)) ||
          (c.id === 'solidtime' && !sameSolidtimeInstance(ca.mode, ca.SOLIDTIME_URL, current)) ||
          (c.id === 'dbhub' && !sameDbhubInstance(ca.mode, ca.DBHUB_URL, current)) ||
          !ok(await p.confirm({ message: `Keep the current ${f.key}?` })))
      ) {
        secrets[f.key] =
          (f.login && login(f.login)) ??
          ok(await p.password({ message: f.prompt, validate: check(f.validate) }));
      }
    }
  };
  if (setup) {
    a.server.host = await text(
      'Server address from your hosting panel (IP or hostname)',
      a.server.host,
      '^[\\w.-]+$',
    );
    a.server.admin = await textDefault(
      'Administrator login from your hosting panel',
      a.server.admin,
      '^[a-z_][a-z0-9_-]*$',
    );
    a.product ??= {};
    a.product.name = await textDefault(
      'Name shown to your team',
      String(a.product.name ?? current.APP_NAME ?? 'Orgfold'),
      '^[^$\\n]+$',
    );
    a.product.description = await text(
      'Short description of your workspace (optional)',
      a.product.description ?? '',
    );
    a.operators = await text(
      'Administrator email for signing into Orgfold (use commas for multiple addresses)',
      a.operators ?? current.OPERATOR_EMAILS ?? '',
      '^[^@\\s,]+@[^@\\s,]+(,[^@\\s,]+@[^@\\s,]+)*$',
    );
  }
  if (only) await component(byId[only]);
  else if (!approvedPlan) {
    const initialSeats = Math.max(a.staffSizing?.seats ?? 0, configuredStaffSeats(current));
    const count = async (message, fallback, minimum) => {
      const defaultValue = String(fallback);
      return Number(
        ok(
          await p.text({
            message,
            defaultValue,
            placeholder: defaultValue,
            validate: (value) => {
              const input = value || defaultValue;
              return !/^\d+$/.test(input) ||
                !Number.isSafeInteger(Number(input)) ||
                Number(input) < minimum
                ? `enter a whole number greater than or equal to ${minimum}`
                : undefined;
            },
          }),
        ),
      );
    };
    const seats = await count(
      'How many employees will have an agent workspace? (0 to skip staff sizing)',
      initialSeats,
      0,
    );
    const peakSessions = seats
      ? await count(
          'How many agent sessions may run at the same time across the team?',
          a.staffSizing?.peakSessions || seats,
          1,
        )
      : 0;
    a.staffSizing = { seats, peakSessions };
    if (existsSync(join(ROOT, '.git'))) {
      a.images.source = ok(
        await p.select({
          message: 'Which version of Orgfold should be installed?',
          initialValue: a.images.source ?? (current.DEPLOY_HOST ? 'registry' : 'server'),
          options: [
            { value: 'server', label: 'Build from this checkout' },
            { value: 'registry', label: 'Use the published release' },
          ],
        }),
      );
    } else {
      a.images.source = 'registry';
    }
    a.domain = await text(
      'Web address for Orgfold. Press Enter for a temporary address, or enter your own.',
      a.domain,
    );
    if (!a.domain) {
      a.domain = previewAddress(await addresses(a.server.host));
      if (!a.domain) die('temporary address needs one public IPv4 target; enter your own domain');
      p.log.info(`Temporary address: https://${a.domain}`);
      a.tls = a.operators.split(',')[0];
    } else {
      a.tls = await text(
        'Email for HTTPS certificates (enter "internal" for private access)',
        a.tls,
        '@|^internal$',
      );
    }
    const automatic = new Set(
      process.env.ORGFOLD_FIRST_RUN === '1' && !current.DEPLOY_HOST
        ? ['postgres', 's3'].filter((id) => !a.components[id])
        : [],
    );
    if (automatic.size === 2) {
      p.log.info('Orgfold will set up the database and file storage on your server.');
    }
    for (const c of askable.filter((c) => c.group === 'base')) {
      if (c.id === 'backups' && modeOf(a, byId.postgres) !== 'install' && modeOf(a, c) === 'skip')
        continue;
      if (automatic.has(c.id)) a.components[c.id] = { mode: 'install' };
      else await component(c);
    }
  }
  return async () => {
    const action = setup && !current.DEPLOY_HOST ? 'Install Orgfold' : 'Apply setup changes';
    const choice = await p.select({
      message: 'Continue or cancel?',
      initialValue: 'cancel',
      options: [
        { value: 'continue', label: action, hint: 'start setup and check the web address' },
        {
          value: 'cancel',
          label: 'Cancel',
          hint: 'keep the server and saved settings as they are',
        },
      ],
    });
    if (choice === 'continue') return true;
    p.cancel(cancellation);
    return false;
  };
}

/**
 * The subcommand wherever it stands: `plan staging` and `staging plan` are the same dry run (a
 * misplaced `plan` must never become a setup that applies). `add` takes the next word (the
 * component), `apply` too (the plan id from the Stack page).
 */
export function command(words) {
  const rest = [...words];
  const i = rest.findIndex((w) =>
    ['plan', 'add', 'verify', 'apply', 'init-wiki', 'backup', 'verify-backup'].includes(w),
  );
  const cmd = i < 0 ? 'setup' : rest.splice(i, 1)[0];
  const only = cmd === 'add' ? rest.splice(i, 1)[0] : undefined;
  const planId = cmd === 'apply' ? rest.splice(i, 1)[0] : undefined;
  return { cmd, only, planId, words: rest };
}

/** The value after a flag, or undefined when the flag is absent (never another argument). */
export const option = (argv, name) =>
  argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined;

const modesOf = (s) => Object.fromEntries((s ?? '').split(',').map((p) => p.split(':')));
const sameModes = (x, y) =>
  Object.keys({ ...x, ...y }).every((id) => (x[id] ?? 'skip') === (y[id] ?? 'skip'));

/**
 * A plan from the Stack page (docs/admin.md "Plan a change") as component -> mode, or an error:
 * it must be approved, made for the active configuration, and only catalog actions outside
 * the base (the database, S3 and mail change only through `pnpm run infra`).
 */
export function checkPlan(plan, stackModes, liveVersion) {
  if (plan.status !== 'approved') {
    return `the plan is ${plan.status}: ${plan.status === 'applied' ? 'it ran already' : 'approve it on the Stack page first'}`;
  }
  const made = modesOf(plan.stackVersion);
  const after = { ...made };
  for (const { component, mode } of plan.actions ?? []) after[component] = mode;
  const now = modesOf(stackModes);
  const current = /^[a-f0-9]{64}$/.test(liveVersion ?? '')
    ? plan.stackVersion === liveVersion
    : sameModes(made, now) || sameModes(after, now);
  if (!plan.stackVersion || !current) {
    return 'the stack changed since this plan was made: ask again on the Stack page';
  }
  const fixed = {};
  for (const { component, mode } of plan.actions ?? []) {
    const c = byId[component];
    if (
      !c ||
      c.tier === 'core' ||
      c.plan === false ||
      c.available === false ||
      !c.modes.includes(mode)
    ) {
      return `the plan has an action outside the catalog: ${component} ${mode}`;
    }
    fixed[component] = mode;
  }
  return Object.keys(fixed).length ? fixed : 'the plan has no actions';
}

/** "No account yet?" for the wizard: services with a free or cheap tier (components.json `offers`). */
export const offersText = (offers) =>
  [
    'No account yet? These start free or cheap:',
    ...offers.map((o) => `  ${o.name}: ${o.free} (${o.url}, checked ${o.checked})`),
  ].join('\n');

/**
 * Values entered in the Stack page's connect cards: secrets join the run's secrets (never the
 * answers file), plain values replace saved answers. Existing approvals cannot be overridden.
 */
export function takeEntered(a, secrets, entered, components) {
  for (const id of components) {
    const c = byId[id];
    if (!c || a.components[id]?.mode !== 'connect') continue;
    for (const f of fields(c, a.components[id])) {
      const v = entered?.[id]?.[f.key];
      if (v === undefined) {
        die(`${f.key} is missing from the approved plan; create and approve a new plan`);
      }
      if (f.secret) {
        if (secrets[f.key] !== undefined && secrets[f.key] !== v)
          die(`${f.key} differs from the approved value; update the Stack plan and approve again`);
        secrets[f.key] = v;
      } else a.components[id][f.key] = v;
    }
  }
}

/** Reads a plan from the server's database through the API container (SSH is the authorization). */
function stackPlan(env, id, verb, ...args) {
  const command = [id, ...args].map(q).join(' ');
  const r = ssh(
    env.DEPLOY_HOST,
    `cd ${q(env.DEPLOY_PATH)} && docker compose exec -T api node apps/api/src/stack-plan.ts ${verb} ${command}`,
    { capture: true },
  );
  if (r.status !== 0) die(`plan ${id}: ${(r.stderr || r.stdout).trim() || 'could not read it'}`);
  return JSON.parse(r.stdout);
}

function installedRelease(env) {
  const result = ssh(
    env.DEPLOY_HOST,
    `cd ${q(env.DEPLOY_PATH)} && exec 9>.deploy.lock && flock -n 9 && test ! -f release.pending && cmp -s release.env release.good.env && cat release.env && printf 'MANIFEST_SHA=%s\\n' "$(sha256sum < release.env | cut -d ' ' -f 1)"`,
    { capture: true },
  );
  const manifest = parseDotenv(result.stdout ?? '');
  if (
    result.status !== 0 ||
    !/^[a-f0-9]{64}$/.test(manifest.MANIFEST_SHA ?? '') ||
    !/^[a-f0-9]{40}$/.test(manifest.INSTALLER_COMMIT ?? '') ||
    !/^\w[\w.-]*$/.test(manifest.RELEASE_VERSION ?? '')
  ) {
    die('the installed release has no verified manifest; run infra setup first');
  }
  return manifest;
}

function runBackup(cmd, envFile) {
  if (!existsSync(envFile))
    die(`${envFile} not found: use this installation's encrypted environment`);
  const current = decrypt(envFile);
  const host = process.env.DEPLOY_HOST ?? current.DEPLOY_HOST;
  const project = process.env.COMPOSE_PROJECT_NAME ?? current.COMPOSE_PROJECT_NAME;
  const path = process.env.DEPLOY_PATH ?? current.DEPLOY_PATH ?? (project && `/opt/${project}`);
  if (!hasBackups(current) || !host || !project || !path) {
    die('configure the backup overlay on this installation first (docs/backups.md)');
  }
  const exec = `docker compose --env-file .env --project-name ${q(project)} exec -T backup`;
  const compatible = `${exec} printenv STACK_BACKUP_OPERATIONS | grep -qx 1`;
  const action =
    cmd === 'backup'
      ? `${exec} /backup/bin/backup.sh full && ${exec} /backup/bin/objects.sh backup`
      : `${exec} /backup/bin/restore-check.sh`;
  const run = `unset COMPOSE_FILE COMPOSE_ENV_FILES COMPOSE_DISABLE_ENV_FILE COMPOSE_PROJECT_NAME COMPOSE_PROFILES
${compatible} || {
  echo "Start the updated backup sidecar before running this command (docs/backups.md)" >&2
  exit 1
}
${action}`;
  const command = `cd ${q(path)} && flock -n -E 5 .deploy.lock sh -c ${q(run)}`;
  const result =
    host === 'local' ? spawnSync('sh', ['-c', command], { stdio: 'inherit' }) : ssh(host, command);
  if (result.status === 5)
    die('another operation holds the installation lock; retry after it finishes');
  if (result.status !== 0) die(`${cmd} failed on the target; inspect the output above`);
}

async function main() {
  process.chdir(ROOT);
  const argv = process.argv.slice(2).filter((x) => x !== '--');
  const VALUED = ['--answers', '--rotate', '--org'];
  const opt = (n) => option(argv, n);
  const rotate = argv.flatMap((x, i) => (x === '--rotate' ? [argv[i + 1]] : []));
  const { cmd, only, planId, words } = command(
    argv.filter((x, i) => !x.startsWith('--') && !VALUED.includes(argv[i - 1])),
  );
  const dry = cmd === 'plan' || argv.includes('--dry-run');
  const envName = words[0] ?? 'production';
  if (cmd === 'backup' || cmd === 'verify-backup') {
    if (dry) die(`${cmd} cannot be run with --dry-run`);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(envName)) die(`invalid environment name: ${envName}`);
    return runBackup(cmd, process.env.DEPLOY_ENV_FILE ?? `deploy/env/${envName}.enc.env`);
  }
  if (cmd === 'init-wiki' && dry) die('init-wiki cannot be run with --dry-run');
  const interactive = !argv.includes('--yes') && !['verify', 'init-wiki'].includes(cmd) && !dry;
  const customAnswers = argv.includes('--answers');
  const file = customAnswers ? opt('--answers') : `deploy/setup/${envName}.answers.json`;
  if (cmd === 'apply' && !/^[0-9a-f-]{36}$/.test(planId ?? '')) {
    die('usage: pnpm run infra -- apply <plan id from the Stack page> [environment]');
  }
  if (planId && rotate.length) die('configure credential rotation outside an approved stack plan');
  if (only && !byId[only]) die(`unknown component ${only} (config/components.json)`);
  if (only && byId[only].available === false) die(`${only} cannot be added yet (docs/TODO.md)`);

  const saved = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  if (saved && (!customAnswers || words[0]) && saved.env !== envName) {
    die(`the answers file does not match the selected environment ${envName}`);
  }
  if (!saved && (!interactive || only || planId))
    die(`${file} not found: run pnpm run infra first`);
  const a = structuredClone(saved) ?? {
    env: envName,
    project: 'app',
    server: { host: '', admin: 'root', user: 'deploy' },
    domain: '',
    tls: '',
    // A published Mac setup command pairs its source archive with the same image release.
    images: { repo: UPSTREAM, version: process.env.ORGFOLD_SETUP_RELEASE ?? 'latest' },
    components: {},
  };
  if (a.server && process.env.KEEP_PORTS !== undefined) a.server.keepPorts = process.env.KEEP_PORTS;
  // An answers file may leave the images out: the newest upstream release (docs/setup.md).
  a.images = { repo: UPSTREAM, version: 'latest', ...a.images };
  const envFile = process.env.DEPLOY_ENV_FILE ?? `deploy/env/${a.env}.enc.env`;
  const prepareKey = preflight(interactive);
  if (!existsSync(envFile)) {
    const remote = saved && `${saved.server.user}@${saved.server.host}`;
    const env = `/opt/${saved?.project}/.env`;
    const serverHasEnv =
      Boolean(remote) &&
      ssh(remote, `test -f ${q(env)}`, { capture: true, timeout: 5 }).status === 0;
    const savedAnswers = Boolean(saved) && !customAnswers;
    const err = freshEnvError({ envExists: false, savedAnswers, serverHasEnv, envFile });
    if (err) die(err);
  }
  const current = decrypt(envFile);
  if (cmd === 'verify')
    return verify(a, current, { org: opt('--org'), mail: argv.includes('--mail') });
  if (cmd === 'init-wiki') {
    if (modeOf(a, byId.wiki) !== 'install' || !current.DEPLOY_HOST || !current.DEPLOY_PATH) {
      die('install the wiki before creating its first owner');
    }
    if (process.stdin.isTTY) die('pass the wiki owner JSON on stdin (docs/wiki.md)');
    const bootstrap = `
      import { readFileSync } from 'node:fs';
      const address = new URL(process.env.APP_URL);
      const probe = process.argv[1] === 'probe';
      const response = await fetch('http://127.0.0.1:3000/api/auth/setup', {
        method: 'POST',
        headers: { host: address.host, origin: address.origin, 'content-type': 'application/json' },
        body: probe ? '{}' : readFileSync(0, 'utf8'),
        signal: AbortSignal.timeout(15_000),
      });
      await response.body?.cancel();
      if (response.headers.get('X-Orgfold-Docmost-Setup') !== 'loopback-v1') process.exitCode = 4;
      else if (response.status === 403) process.exitCode = 3;
      else process.exitCode = (probe ? response.status === 400 : response.ok) ? 0 : 1;
    `;
    const node = `docker compose exec -T docmost node --input-type=module -e ${q(bootstrap)}`;
    const locked = `${node} probe </dev/null && exec ${node} create`;
    const result = ssh(
      current.DEPLOY_HOST,
      `cd ${q(current.DEPLOY_PATH)} && flock -n .deploy.lock sh -c ${q(locked)}`,
      { input: readFileSync(0, 'utf8'), capture: true },
    );
    if (result.status === 4) die('upgrade Docmost through Orgfold before creating its first owner');
    if (result.status === 3)
      die('Docmost refused first-owner setup (the workspace may already exist)');
    if (result.status !== 0) die('Docmost setup failed; check the owner JSON and wiki health');
    console.log('Docmost owner created. Sign in to the wiki with that account.');
    return;
  }

  const secrets = argv.includes('--secrets-stdin') ? parseDotenv(readFileSync(0, 'utf8')) : {};
  for (const [k, v] of Object.entries(process.env)) {
    if (!k.startsWith('INFRA_')) continue;
    secrets[k.slice(6)] = v;
    delete process.env[k]; // no child process (ssh, sops, deploy) needs them
  }
  let fixed;
  let expectedApproval;
  let expectedStackVersion;
  let releaseToKeep;
  if (planId) {
    const got = stackPlan(current, planId, 'get');
    const liveVersion = got.liveVersion;
    if (!/^[a-f0-9]{64}$/.test(liveVersion ?? '')) {
      die('the installed stack must report a configuration fingerprint; run infra setup first');
    }
    expectedStackVersion = liveVersion;
    if (stackConfigRevision(current) !== liveVersion) {
      die(`plan ${planId}: local and installed settings differ; reconcile them before applying`);
    }
    fixed = checkPlan(got, current.STACK_MODES, liveVersion);
    if (typeof fixed === 'string') die(`plan ${planId}: ${fixed}`);
    if (got.liveModes !== undefined) {
      const live = checkPlan(got, got.liveModes, liveVersion);
      if (typeof live === 'string') die(`plan ${planId}: target reports ${live}`);
    }
    releaseToKeep = installedRelease(current);
    expectedApproval = got.revision;
    for (const [id, mode] of Object.entries(fixed)) {
      a.components[id] ??= {};
      a.components[id].mode = mode;
    }
    takeEntered(a, secrets, got.connect, Object.keys(fixed));
  }
  const confirm = interactive ? await ask(a, current, secrets, only, Boolean(fixed)) : undefined;
  const errors = validateAnswers(a, current);
  if (errors.length) die(`${file}:\n  ${errors.join('\n  ')}`);
  const source =
    releaseToKeep?.INSTALLER_COMMIT ??
    (a.images.source === 'server'
      ? execFileSync('git', ['rev-parse', '--verify', 'HEAD^{commit}'], { encoding: 'utf8' }).trim()
      : undefined);
  // A rollback restores configuration, but databases may already have consumed these keys.
  // Only recover missing generated keys for local installs, never a candidate's other settings.
  const target = fingerprint(JSON.stringify([basename(envFile), a.server.host, a.project]));
  const recovery = join(dirname(envFile), `.orgfold-candidate-${target}`);
  const pending = new Map();
  const inputs = { ...current };
  for (const c of catalog) {
    if (!c.install?.retain || !runsLocally(c, modeOf(a, c))) continue;
    const keys = Object.keys(c.install.env ?? {}).filter(
      (k) => c.install.retain.includes(k) && c.install.env[k].includes('{hex:') && !current[k],
    );
    if (!keys.length) continue;
    const path = join(recovery, `${c.id}.enc.env`);
    const prior = decrypt(path);
    for (const key of keys) if (prior[key]) inputs[key] = prior[key];
    pending.set(path, { keys, prior });
  }
  const out = render(a, inputs, { rotate, secrets, previous: saved, source });
  if (releaseToKeep) out.env.IMAGE_LLM_CLI = current.IMAGE_LLM_CLI;
  if (fixed) {
    const selected = Object.keys(fixed).map((id) => byId[id]);
    const keys = new Set(['STACK_MODES', 'COMPOSE_PROFILES']);
    for (const c of selected) {
      for (const k of [...Object.keys(c.install?.env ?? {}), ...(c.keys ?? [])]) keys.add(k);
      for (const f of [...fields(c, saved?.components[c.id]), ...fields(c, a.components[c.id])]) {
        keys.add(f.key);
      }
    }
    if (fixed.linear) keys.add('TRACKER');
    // An upgraded server with a custom port gets the address it already answers on written down.
    if (!current.BETTER_AUTH_URL) keys.add('BETTER_AUTH_URL');
    const oldModes = modesOf(current.STACK_MODES);
    const newModes = modesOf(out.env.STACK_MODES);
    const modeChanged = catalog.some(
      (c) => !fixed[c.id] && (oldModes[c.id] ?? 'skip') !== (newModes[c.id] ?? 'skip'),
    );
    const profiles = new Set(selected.map((c) => c.install?.profile));
    const oldProfiles = (current.COMPOSE_PROFILES ?? '').split(',').filter((p) => !profiles.has(p));
    const newProfiles = out.env.COMPOSE_PROFILES.split(',').filter((p) => !profiles.has(p));
    const extraKey = Object.keys({ ...current, ...out.env }).find(
      (key) => !keys.has(key) && current[key] !== out.env[key],
    );
    if (extraKey || modeChanged || oldProfiles.sort().join(',') !== newProfiles.sort().join(',')) {
      die(
        `settings outside the approved actions changed${extraKey ? ` (${extraKey})` : ''}; configure them through infra first`,
      );
    }
  }
  const domainChanged = current.APP_DOMAIN && current.APP_DOMAIN !== out.env.APP_DOMAIN;
  if (domainChanged && (!current.SMTP_URL || !out.env.SMTP_URL))
    die('connect and verify email on the current domain before changing the app address');
  const mailChanged = ['SMTP_URL', 'MAIL_FROM'].some((k) => current[k] !== out.env[k]);
  const rotateErr = rotateErrors(rotate);
  if (rotateErr.length) die(rotateErr.join('\n'));
  if (out.invalid.length) die(`invalid value (format, or contains $): ${out.invalid.join(', ')}`);
  const dnsWarning = await checkDns(a, out.env);
  const release =
    releaseToKeep?.RELEASE_VERSION ??
    source ??
    (a.images.version === 'latest'
      ? await latestRelease(a.images.repo).catch((err) => die(err.message))
      : a.images.version);
  const capacity = serverCapacity(a, out.env);
  if (interactive && cmd === 'setup') {
    console.log(
      `\n${installationReview({ a, current, next: out.env, ...capacity, dnsWarning })}\n`,
    );
    if (source)
      console.log(`Orgfold will build the checked-in code from ${source.slice(0, 12)}.\n`);
  } else {
    if (dnsWarning) console.warn(`  warning: ${dnsWarning}`);
    if (source && !releaseToKeep)
      console.log(
        `Build on the target from Git commit ${source}. Commit any product changes you want included.`,
      );
    console.log(plan({ a, current, next: out.env, ...out, ...capacity, release }));
  }
  if (dry) return;
  if (out.missing.length)
    die(`missing secrets: ${out.missing.map((k) => `INFRA_${k}`).join(', ')}`);
  if (confirm && !(await confirm())) return;
  if (domainChanged) {
    const smtp = ssh(current.DEPLOY_HOST, `cd ${q(current.DEPLOY_PATH)} && ${byId.smtp.verify}`, {
      capture: true,
    });
    if (smtp.status !== 0)
      die('mail verification on the current domain failed; fix it before changing the app address');
  }

  prepareKey?.();
  const attempt = randomUUID();
  if (planId) {
    if (!/^[0-9a-f]{64}$/.test(expectedApproval ?? ''))
      die('the server does not support verified apply claims; upgrade Orgfold first');
    console.log(`Stack plan ${planId}, apply attempt ${attempt}`);
    stackPlan(current, planId, 'claim', attempt, expectedApproval);
  }
  let safeToRelease = false;
  let staging;
  let keepCandidate = false;
  let deployEnv = envFile;
  try {
    if (toDotenv(current) !== toDotenv(out.env)) {
      mkdirSync(dirname(envFile), { recursive: true });
      staging = mkdtempSync(join(dirname(envFile), '.orgfold-candidate-'));
      deployEnv = join(staging, 'candidate.enc.env');
      encrypt(deployEnv, out.env, envFile);
      for (const [path, { keys, prior }] of pending) {
        const values = Object.entries(out.env).filter(([k]) => keys.includes(k));
        if (values.every(([k, v]) => prior[k] === v)) continue;
        const temp = join(staging, basename(path));
        encrypt(temp, Object.fromEntries(values), envFile);
        mkdirSync(recovery, { recursive: true, mode: 0o700 });
        // A concurrent first install must not overwrite the keys that won the race.
        if (Object.keys(prior).length) renameSync(temp, path);
        else linkSync(temp, path);
      }
    }
    if (!planId) await bootstrap(a, out.env, interactive);
    if (!releaseToKeep && out.env.COMPOSE_PROFILES.split(',').includes('llm-cli'))
      llmCli(out.env, source);
    const backups = hasBackups(out.env);
    if (!backups) console.warn('  warning: no backups configured (docs/backups.md): --skip-backup');
    const runDeploy = (args) =>
      spawnSync('node', ['scripts/deploy.mjs', a.env, ...args], {
        stdio: 'inherit',
        env: {
          ...process.env,
          ...(releaseToKeep?.IMAGE_CALDIY ? { IMAGE_CALDIY: releaseToKeep.IMAGE_CALDIY } : {}),
          DEPLOY_ENV_FILE: deployEnv,
        },
      }).status;
    const deploy = runDeploy([
      '--version',
      release,
      '--component-setup',
      ...(source ? ['--source', source] : []),
      '--pending',
      attempt,
      ...(expectedStackVersion ? ['--expect-stack-version', expectedStackVersion] : []),
      ...(releaseToKeep ? ['--reuse-release', releaseToKeep.MANIFEST_SHA] : []),
      ...(backups ? [] : ['--skip-backup']),
    ]);
    if (deploy === 5) {
      safeToRelease = true;
      die('another deploy holds the installation lock; retry after it finishes');
    }
    if (deploy === 6) {
      safeToRelease = true;
      die('the target changed after approval; approve a new plan for the active configuration');
    }
    keepCandidate = !planId;
    if (deploy !== 0)
      die('deploy failed: inspect the deployment and recover its staged configuration');
    console.log('verify');
    // The deployment and post-deploy commands returned success. The read-only verification
    // can fail without leaving a remote mutation running.
    safeToRelease = true;
    verify(a, out.env, {
      org: opt('--org'),
      mail: mailChanged || only === 'smtp' || cmd === 'setup' || argv.includes('--mail'),
    });
    safeToRelease = false;
    // ORGFOLD-98: keep approval and connection values for recovery until verification succeeds.
    if (runDeploy(['--accept', attempt]) !== 0)
      die('could not record the verified release; inspect the target before retrying');
    if (staging) renameSync(deployEnv, envFile);
    keepCandidate = false;
    for (const path of pending.keys()) rmSync(path, { force: true });
    if (interactive && !planId && modeOf(a, byId.vault) !== 'skip') {
      vaultPush(a, out.env, out.generated);
    }
    if (interactive || planId) {
      writeFileSync(file, `${JSON.stringify(a, null, 2)}\n`);
    }
    if (planId) {
      stackPlan(out.env, planId, 'applied', attempt);
    }
  } catch (error) {
    if (planId && safeToRelease) stackPlan(out.env, planId, 'release', attempt);
    else if (planId)
      console.error(`Apply claim ${attempt} remains. Inspect the target before releasing it.`);
    if (keepCandidate && staging) {
      const recoveryAnswers = join(staging, 'answers.json');
      writeFileSync(recoveryAnswers, `${JSON.stringify(a, null, 2)}\n`, { mode: 0o600 });
      console.error(`Candidate retained at ${deployEnv} with answers at ${recoveryAnswers}.`);
    }
    throw error;
  } finally {
    if (staging && !keepCandidate) rmSync(staging, { recursive: true, force: true });
  }
  console.log(`\n${summary(a, out.env, release)}`);
  if (interactive && cmd === 'setup' && modeOf(a, byId.smtp) === 'skip') {
    // The link is a credential. Print it only to the interactive operator's terminal.
    if (process.stdout.isTTY) {
      const result = ssh(
        out.env.DEPLOY_HOST,
        `cd ${q(out.env.DEPLOY_PATH)} && docker compose exec -T api node apps/api/src/bootstrap-owner.ts`,
        { capture: true },
      );
      if (result.status === 0)
        console.log(`\nFirst sign-in link (expires in 5 minutes):\n${result.stdout.trim()}`);
      else if (result.status === 3)
        console.log('The initial operator already exists. Connect SMTP to recover access.');
      else die('could not issue the first sign-in link; check bootstrap-owner on the target');
    }
  }
  console.log(`\nDone: https://${a.domain}. Commit ${file} and ${envFile} (values are encrypted).`);
}

/** What the run left on the server, connected and skipped, with addresses: the run's receipt. */
export function summary(a, env, release) {
  const by = { install: [], connect: [], skip: [] };
  for (const c of catalog.filter((c) => c.available !== false)) {
    const where = c.id === 'core' ? `https://${a.domain} (${release})` : env[c.install?.site];
    by[modeOf(a, c)]?.push(`  ${c.id.padEnd(10)} ${c.description}${where ? `: ${where}` : ''}`);
  }
  return [
    'Installed on the server:',
    ...by.install,
    ...(by.connect.length ? ['Connected:', ...by.connect] : []),
    ...(by.skip.length ? ['Not added yet (pnpm run infra -- add <component>):', ...by.skip] : []),
  ].join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    await main();
  } catch (err) {
    if (!(err instanceof InfraError)) throw err;
    console.error(`infra: ${err.message}`);
    process.exitCode = 1;
  }
}
