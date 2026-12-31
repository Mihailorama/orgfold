// Operator console (docs/admin.md): access, suspension, limits, user actions, "view as user",
// audit rows and the one RLS exception.
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  auditLog,
  platformAi,
  rewardGrants,
  session,
  stackPlans,
  stackUpdate,
  user as users,
  withOperatorRead,
  withOrg,
} from '@app/db';
import { and, eq, like } from 'drizzle-orm';
import type { LightMyRequestResponse } from 'fastify';
import * as OTPAuth from 'otpauth';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// The operator list is env (read once at import), so set it before the app loads.
const opEmail = `op-${randomUUID()}@example.com`;
process.env.OPERATOR_EMAILS = opEmail.toUpperCase(); // matched case-insensitively
const staffProjectId = randomUUID();
const staffKeyDigest = 'a'.repeat(64);
process.env.STAFF_AGENT_SEATS = JSON.stringify({
  orgId: 'fixture-staff-org',
  seats: {
    'fixture-staff-user': { name: 'first', membershipId: 'fixture-membership' },
    'legacy-user': 'legacy-seat',
  },
  projectReads: {
    [staffKeyDigest]: {
      userId: 'fixture-staff-user',
      membershipId: 'fixture-membership',
      projectIds: [staffProjectId],
    },
  },
});
const { buildApp } = await import('../src/app.ts');
const { db, pool } = await import('../src/db.ts');
const { allowedOrigins, env } = await import('../src/env.ts');
const objectStorage = await import('../src/s3.ts');
const { ensureBucket, getJson } = objectStorage;
const temporalApi = await import('../src/temporal.ts');
const { closeTemporal, crmDeliveryStatus, crmEventSeen, crmWorkflowId, temporal } = temporalApi;
const { syncOperators } = await import('../src/operator-guard.ts');
const { signUp: codeSignUp } = await import('./sign-in.ts');

const app = await buildApp();
const origin = allowedOrigins[0]!;
const ip = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;
const stackCli = async (verb: string, id: string, ...args: string[]) => {
  const { stdout } = await promisify(execFile)(process.execPath, [
    fileURLToPath(new URL('../src/stack-plan.ts', import.meta.url)),
    verb,
    id,
    ...args,
  ]);
  return JSON.parse(stdout);
};

afterAll(async () => {
  await app.close();
  await closeTemporal();
  await pool.end();
});

/** A browser's cookie jar: applies Set-Cookie (incl. expiry) to the previous cookie header. */
function jar(res: LightMyRequestResponse, prev = '') {
  const map = new Map(
    prev
      .split('; ')
      .filter(Boolean)
      .map((c) => [c.slice(0, c.indexOf('=')), c.slice(c.indexOf('=') + 1)] as const),
  );
  for (const c of res.cookies as { name: string; value: string; maxAge?: number }[]) {
    if (c.maxAge === 0 || c.value === '') map.delete(c.name);
    else map.set(c.name, c.value);
  }
  return [...map].map(([k, v]) => `${k}=${v}`).join('; ');
}

type Browser = { id: string; email: string; cookie: string };
async function call(
  b: { cookie: string } | null,
  method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE',
  url: string,
  payload?: object,
  headers: Record<string, string> = {},
) {
  const res = await app.inject({
    method,
    url,
    remoteAddress: ip(),
    headers: { origin, ...(b?.cookie && { cookie: b.cookie }), ...headers },
    ...(payload && { payload }),
  });
  if (b) b.cookie = jar(res, b.cookie);
  return res;
}
const get = (b: { cookie: string } | null, url: string, headers?: Record<string, string>) =>
  call(b, 'GET', url, undefined, headers);
const post = (b: { cookie: string } | null, url: string, payload: object = {}) =>
  call(b, 'POST', url, payload);

const signUp = (email?: string): Promise<Browser> => codeSignUp(app, email);

async function createOrg(b: Browser) {
  const res = await post(b, '/api/auth/organization/create', { name: 'Acme', slug: randomUUID() });
  expect(res.statusCode).toBe(200);
  return res.json() as { id: string; slug: string };
}

/** TOTP on, as the security page does it (the code check itself is covered in mfa.test.ts). */
async function enrolTotp(b: Browser) {
  const { totpURI } = (await post(b, '/api/auth/two-factor/enable')).json();
  const code = (OTPAuth.URI.parse(totpURI) as OTPAuth.TOTP).generate();
  expect((await post(b, '/api/auth/two-factor/verify-totp', { code })).statusCode).toBe(200);
}

const operatorRows = (orgId: string, action: string) =>
  withOrg(db, orgId, (tx) =>
    tx
      .select()
      .from(auditLog)
      .where(and(eq(auditLog.orgId, orgId), eq(auditLog.action, action))),
  );

let op: Browser;
let beforeEnrolment: Browser;
let owner: Browser;
let org: { id: string; slug: string };

beforeAll(async () => {
  beforeEnrolment = await signUp(opEmail);
  op = await signUp(opEmail);
  owner = await signUp();
  org = await createOrg(owner);
}, 20_000); // slow while the other test files run in parallel

describe('operator access', () => {
  it('needs the listed account, synced role, TOTP and a fresh session', async () => {
    expect((await get(null, '/api/admin/orgs')).statusCode).toBe(401);
    // Listed: the role is applied on the first request (or by the sync), but TOTP is required.
    expect((await get(op, '/api/admin/me')).json()).toEqual({
      error: 'operators need two-factor authentication',
    });
    expect((await db.select().from(users).where(eq(users.id, op.id)))[0]?.role).toBe('operator');
    await enrolTotp(op);
    expect((await get(op, '/api/admin/me')).json()).toMatchObject({ id: op.id });

    // An old session is not enough: sign in again.
    const age = (createdAt: Date) =>
      db.update(session).set({ createdAt }).where(eq(session.userId, op.id));
    await age(new Date(Date.now() - 2 * 3600_000));
    expect((await get(op, '/api/admin/me')).statusCode).toBe(401);
    await age(new Date());
    expect((await get(op, '/api/admin/me')).statusCode).toBe(200);
  });

  it('the sync removes the role from accounts no longer listed; the role alone is nothing', async () => {
    const stale = await signUp();
    await enrolTotp(stale);
    await db.update(users).set({ role: 'operator' }).where(eq(users.id, stale.id));
    expect((await get(stale, '/api/admin/me')).statusCode).toBe(403);
    expect((await syncOperators()).demoted).toBeGreaterThanOrEqual(1);
    expect((await db.select().from(users).where(eq(users.id, stale.id)))[0]?.role).toBe('user');
    expect((await db.select().from(users).where(eq(users.id, op.id)))[0]?.role).toBe('operator');
  });

  it('org owners get 403 on every operator route, also with 2FA', async () => {
    await enrolTotp(owner);
    const routes: [string, string, object?][] = [
      ['GET', '/api/admin/orgs'],
      ['GET', `/api/admin/orgs/${org.id}`],
      ['GET', '/api/admin/users'],
      ['POST', `/api/admin/orgs/${org.id}/suspend`, { reason: 'test' }],
      ['PATCH', `/api/admin/orgs/${org.id}/limits`, { reason: 'test', seats: 5 }],
      ['POST', `/api/admin/users/${owner.id}/revoke-sessions`, { reason: 'test' }],
      ['POST', `/api/admin/users/${op.id}/impersonate`, { reason: 'test' }],
    ];
    for (const [method, url, payload] of routes) {
      const res = await call(owner, method as 'GET', url, payload);
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
    // The admin plugin's own endpoints are closed for everyone, operators included.
    expect((await post(op, '/api/auth/admin/list-users')).statusCode).toBe(404);
    expect(
      (await post(op, '/api/auth/admin/set-role', { userId: owner.id, role: 'operator' }))
        .statusCode,
    ).toBe(404);
  });

  it('the admin plugin endpoints stay closed for any URL spelling', async () => {
    const body = { userId: owner.id, role: 'operator' };
    for (const url of [
      '/api/auth/admin/list-users',
      '//api/auth/admin/list-users',
      '/api//auth/admin/list-users',
      '/api/auth//admin/list-users',
      '/api/auth/%61dmin/list-users',
      '/api/auth/admin%2Flist-users',
      '/api/auth/admin/list%2Dusers',
      '/api/%61uth/admin/list-users',
      '/api/auth/./admin/list-users',
      '/api/auth/x/../admin/list-users',
      '/api/auth/admin/set-role',
      '/api/auth/%61dmin/set-role',
      '/api/auth/api-key/list',
      '/api/auth/%61pi-key/list',
    ]) {
      for (const method of ['GET', 'POST'] as const) {
        const res = await call(op, method, url, method === 'POST' ? body : undefined);
        expect(res.statusCode, `${method} ${url}`).toBe(404);
      }
    }
    expect((await db.select().from(users).where(eq(users.id, owner.id)))[0]?.role).not.toBe(
      'operator',
    );
  });
});

describe('stack (docs/admin.md "Stack")', () => {
  it('lists the catalog with how each component runs here and whether it answers', async () => {
    await ensureBucket();
    expect((await get(owner, '/api/admin/stack')).statusCode).toBe(403);
    const res = await get(op, '/api/admin/stack');
    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      reported: boolean;
      profile: { name: string };
      components: { id: string; mode: string | null; status: string; group: string }[];
      organizationIntegrations: unknown;
      staffWorkspaces: unknown;
    };
    expect(body.reported).toBe(true); // STACK_MODES from .env.example
    const by = Object.fromEntries(body.components.map((c) => [c.id, c]));
    expect(by.core).toMatchObject({ mode: 'install', status: 'up', group: 'app' });
    expect(by.postgres).toMatchObject({ mode: 'install', status: 'up', group: 'base' });
    expect(by.s3).toMatchObject({ mode: 'install', status: 'up', url: null }); // an API, not a UI
    expect(by.smtp).toMatchObject({ mode: 'connect', status: 'unchecked' });
    expect(by.crm).toMatchObject({ mode: 'skip', status: 'unchecked', group: 'product' });
    expect(body.components.filter((c) => c.group === 'coding').map((c) => c.id)).toEqual([
      't3code',
      'paseo',
      'bb',
      'orca',
    ]);
    expect(by.backups).toMatchObject({ group: 'base', modes: [], ramMiB: 320 });
    expect(by.n8n).toBeUndefined(); // each organization manages its own webhook destinations
    expect(body.organizationIntegrations).toEqual([
      {
        id: 'n8n',
        title: 'Workflow automation (n8n)',
        description: 'Send organization events to a workflow you already run.',
        setup: '/settings/webhooks',
      },
    ]);
    expect(by.vault).toMatchObject({ description: expect.stringMatching(/\(Vaultwarden\)$/) });
    expect(body.components.some((c) => /docs\//.test(JSON.stringify(c)))).toBe(false);
    expect(body.staffWorkspaces).toEqual([
      {
        name: 'first',
        userId: 'fixture-staff-user',
        active: false,
        readableProjects: [staffProjectId],
      },
    ]);
    expect(res.body).not.toContain(staffKeyDigest);
  });

  it('reports the running release and configured backup overlay only to operators', async () => {
    vi.stubEnv('STACK_BACKUPS_ENABLED', '1');
    vi.stubEnv('STACK_RELEASE_VERSION', 'v1.2.3-preview');
    try {
      expect((await get(owner, '/api/admin/stack')).statusCode).toBe(403);
      const enabled = await get(op, '/api/admin/stack');
      expect(enabled.statusCode, enabled.body).toBe(200);
      expect(enabled.json()).toMatchObject({
        backupsConfigured: true,
        releaseVersion: 'v1.2.3-preview',
      });
      vi.stubEnv('STACK_BACKUPS_ENABLED', '0');
      vi.stubEnv('STACK_RELEASE_VERSION', 'invalid release');
      const disabled = await get(op, '/api/admin/stack');
      expect(disabled.statusCode, disabled.body).toBe(200);
      expect(disabled.json()).toMatchObject({ backupsConfigured: false, releaseVersion: null });
      vi.stubEnv('STACK_RELEASE_VERSION', 'pinned');
      const digest = `sha256:${'a'.repeat(64)}`;
      vi.stubEnv('STACK_API_IMAGE', `registry.example.test/api@${digest}`);
      const pinned = await get(op, '/api/admin/stack');
      expect(pinned.statusCode, pinned.body).toBe(200);
      expect(pinned.json().releaseVersion).toBe(digest);
      vi.stubEnv('STACK_RELEASE_VERSION', '');
      const digestOnly = await get(op, '/api/admin/stack');
      expect(digestOnly.statusCode, digestOnly.body).toBe(200);
      expect(digestOnly.json().releaseVersion).toBe(digest);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('treats a missing or failing public route as down and accepts a sign-in redirect', async () => {
    const previousModes = env.STACK_MODES;
    const url = 'https://vault.example.com';
    const fetchSite = vi.fn<typeof fetch>();
    vi.stubEnv('VAULT_PUBLIC_URL', url);
    vi.stubGlobal('fetch', fetchSite);
    env.STACK_MODES = 'vault:install';
    try {
      const vaultStatus = async (response: Response) => {
        fetchSite.mockResolvedValueOnce(response);
        const result = await get(op, '/api/admin/stack');
        expect(result.statusCode, result.body).toBe(200);
        return result.json().components.find((c: { id: string }) => c.id === 'vault').status;
      };
      expect(await vaultStatus(new Response(null, { status: 404 }))).toBe('down');
      expect(await vaultStatus(new Response(null, { status: 503 }))).toBe('down');
      expect(await vaultStatus(new Response(null, { status: 204 }))).toBe('up');
      expect(
        await vaultStatus(new Response(null, { status: 302, headers: { location: '/sign-in' } })),
      ).toBe('up');
      expect(await vaultStatus(new Response(null, { status: 302 }))).toBe('down');
      for (const location of ['https://[', 'javascript:alert(1)']) {
        expect(await vaultStatus(new Response(null, { status: 302, headers: { location } }))).toBe(
          'down',
        );
      }
    } finally {
      env.STACK_MODES = previousModes;
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('keeps Solidtime reporting operator-only and skips an unconfigured report', async () => {
    expect((await get(owner, '/api/admin/stack/solidtime')).statusCode).toBe(403);
    const report = await get(op, '/api/admin/stack/solidtime');
    expect(report.statusCode).toBe(404);
    expect(report.headers['cache-control']).toBe('no-store');
  });

  it('queues only a fresh, explicitly mapped Solidtime report and deduplicates delivery', async () => {
    const clientId = randomUUID();
    const otherClient = randomUUID();
    const companyId = randomUUID();
    const projectId = randomUUID();
    const prevModes = env.STACK_MODES;
    env.STACK_MODES = 'solidtime:connect';
    vi.stubEnv('SOLIDTIME_URL', 'https://time.example.test');
    vi.stubEnv('SOLIDTIME_API_TOKEN', 'fixture.api.token');
    vi.stubEnv('SOLIDTIME_REPORT_ORG_ID', randomUUID());
    vi.stubEnv('SOLIDTIME_CRM_ENABLED', 'true');
    vi.stubEnv(
      'SOLIDTIME_CRM_COMPANIES',
      JSON.stringify({ [clientId.toUpperCase()]: companyId.toUpperCase() }),
    );
    const originalFetch = globalThis.fetch;
    let seconds = 54;
    vi.stubGlobal('fetch', (url: URL | string | Request, init?: RequestInit) => {
      if (!(url instanceof URL) || url.hostname !== 'time.example.test')
        return originalFetch(url, init);
      if (url.pathname.endsWith('/aggregate'))
        return Promise.resolve(
          Response.json({
            data: {
              seconds: seconds + 36000,
              grouped_data: [
                {
                  key: clientId.toUpperCase(),
                  seconds,
                  grouped_data: [{ key: projectId.toUpperCase(), seconds }],
                },
                { key: otherClient, seconds: 36000, grouped_data: null },
              ],
            },
          }),
        );
      const data = url.pathname.endsWith('/clients')
        ? [
            { id: clientId, name: 'Acme' },
            { id: otherClient, name: 'Hidden' },
          ]
        : [{ id: projectId, name: 'Launch' }];
      return Promise.resolve(Response.json({ data, links: { next: null } }));
    });
    try {
      const report = '/api/admin/stack/solidtime';
      const path = `${report}/crm`;
      const { clients, end } = (await get(op, report)).json();
      const { revision } = clients[0].crm;
      const approval = { clientId: clientId.toUpperCase(), revision, periodEnd: end.slice(0, 10) };
      expect(clients[0].crm.companyId).toBe(companyId);
      expect(clients[0]).toMatchObject({ hours: 0.02, projects: [{ hours: 0.02 }] });
      expect(clients[1].crm).toBeUndefined();
      expect((await post(owner, path, approval)).statusCode).toBe(403);
      expect((await post(op, path, { ...approval, clientId: otherClient })).statusCode).toBe(404);
      const age = (createdAt: Date) =>
        db.update(session).set({ createdAt }).where(eq(session.userId, op.id));
      await age(new Date(Date.now() - 12 * 60_000));
      try {
        expect((await post(op, path, approval)).statusCode).toBe(401);
      } finally {
        await age(new Date());
      }
      vi.stubEnv('SOLIDTIME_CRM_COMPANIES', JSON.stringify({ [clientId]: randomUUID() }));
      expect((await post(op, path, approval)).statusCode).toBe(409);
      vi.stubEnv('SOLIDTIME_CRM_COMPANIES', JSON.stringify({ [clientId]: companyId }));
      seconds = 7200;
      expect((await post(op, path, approval)).statusCode).toBe(409);
      expect(await crmEventSeen(`solidtime:${revision}`)).toBe(false);
      seconds = 54;
      const responses = await Promise.all([post(op, path, approval), post(op, path, approval)]);
      const queued = responses.find((response) => response.statusCode === 202)!;
      expect(queued.statusCode, queued.body).toBe(202);
      expect(queued.json()).toEqual({ status: 'queued' });
      expect(responses.every((response) => [202, 409].includes(response.statusCode))).toBe(true);
      const approvals = await withOperatorRead(db, (tx) =>
        tx
          .select()
          .from(auditLog)
          .where(
            and(
              eq(auditLog.action, 'operator.solidtime.crm.approved'),
              eq(auditLog.target, revision),
            ),
          ),
      );
      expect(approvals).toHaveLength(1);
      expect((await post(op, path, approval)).json()).toEqual({
        status: 'queued',
      });
      const event = `solidtime:${revision}`;
      await (await temporal()).workflow
        .getHandle(crmWorkflowId(event))
        .terminate('fixture failure');
      expect(await crmDeliveryStatus(event)).toBe('failed');
      // An approved snapshot can be retried even after the underlying report has changed.
      seconds = 18000;
      expect((await post(op, path, approval)).json()).toEqual({ status: 'queued' });
      expect(await crmDeliveryStatus(event)).toBe('queued');
      const note = await getJson(
        env.S3_BUCKET,
        `crm-solidtime/${approval.periodEnd}/${revision}.json`,
      );
      expect(note).toMatchObject({ companyId, body: expect.stringContaining('Launch: 0.02 h') });
      expect(JSON.stringify(note)).not.toContain('Hidden');

      const next = (await get(op, report)).json().clients[0].crm.revision;
      const recovered = { ...approval, revision: next };
      const stage = vi
        .spyOn(objectStorage, 'putJson')
        .mockRejectedValueOnce(new Error('fixture staging failed'));
      try {
        expect((await post(op, path, recovered)).statusCode).toBe(500);
      } finally {
        stage.mockRestore();
      }
      const rejected = await withOperatorRead(db, (tx) =>
        tx
          .select()
          .from(auditLog)
          .where(
            and(eq(auditLog.action, 'operator.solidtime.crm.approved'), eq(auditLog.target, next)),
          ),
      );
      expect(rejected).toHaveLength(0);
      const dispatch = vi
        .spyOn(temporalApi, 'startCrmSync')
        .mockRejectedValueOnce(new Error('fixture dispatch failed'));
      try {
        expect((await post(op, path, recovered)).statusCode).toBe(500);
      } finally {
        dispatch.mockRestore();
      }
      expect(await crmDeliveryStatus(`solidtime:${next}`)).toBeNull();
      seconds = 21600;
      expect((await post(op, path, recovered)).json()).toEqual({ status: 'queued' });
    } finally {
      env.STACK_MODES = prevModes;
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
    }
  });

  it('binds one console update to the live stack, reviewed release and recent two-factor sign-in', async () => {
    const path = '/api/admin/stack/update';
    const old = env.STACK_CONFIG_REVISION;
    const stack = 'a'.repeat(64);
    const version = 'v1.10.0';
    const digest = `sha256:${'b'.repeat(64)}`;
    const offer = {
      id: randomUUID(),
      from: 'v1.9.9',
      version,
      stack,
      commit: 'f'.repeat(40),
      manifest: 'c'.repeat(64),
      images: { api: digest, worker: digest, web: digest },
    };
    const approve = (change = {}, browser = op) => post(browser, path, { ...offer, ...change });
    const age = (createdAt: Date) =>
      db.update(session).set({ createdAt }).where(eq(session.userId, op.id));
    const fetchReleases = vi.fn(async () =>
      Response.json([{ tag_name: version, body: '<script>untrusted</script>' }]),
    );
    try {
      expect((await approve()).statusCode).toBe(404);
      env.FLAGS_ON.push('console-update');
      env.STACK_CONFIG_REVISION = stack;
      vi.stubEnv('STACK_RELEASE_VERSION', offer.from);
      vi.stubEnv('STACK_BACKUPS_ENABLED', '1');
      vi.stubGlobal('fetch', fetchReleases);
      expect((await get(op, path)).json().reason).toBe('absent');
      await db.insert(stackUpdate).values({ report: { offer, reason: null, missing: [] } });
      expect((await get(op, path)).json()).toMatchObject({
        offer,
        latest: { version, notes: '<script>untrusted</script>' },
      });
      expect((await approve({}, owner)).statusCode).toBe(403);
      expect((await approve({}, beforeEnrolment)).statusCode).toBe(401);
      await age(new Date(Date.now() - 20 * 60_000));
      expect((await approve()).statusCode).toBe(401);
      await age(new Date());
      for (const change of [
        { id: randomUUID() },
        { version: 'v2.0.0' },
        { stack: 'b'.repeat(64) },
        { images: { ...offer.images, worker: `sha256:${'c'.repeat(64)}` } },
      ])
        expect((await approve(change)).statusCode).toBe(409);
      env.STACK_CONFIG_REVISION = 'd'.repeat(64);
      expect((await approve()).statusCode).toBe(409);
      env.STACK_CONFIG_REVISION = stack;
      const id = randomUUID();
      await db.insert(stackPlans).values({
        id,
        request: 'update test',
        stackVersion: stack,
        applyRunId: randomUUID(),
        status: 'approved',
      });
      try {
        expect((await get(op, path)).json().reason).toBe('busy');
        expect((await approve()).statusCode).toBe(409);
      } finally {
        await db.delete(stackPlans).where(eq(stackPlans.id, id));
      }
      fetchReleases.mockResolvedValueOnce(new Response(null, { status: 503 }));
      expect((await approve()).statusCode).toBe(409);
      const attempts = fetchReleases.mock.calls.length;
      for (let i = 0; i < 2; i++)
        expect.soft((await get(op, path)).json()).toMatchObject({ latest: null, reason: 'lookup' });
      expect(fetchReleases).toHaveBeenCalledTimes(attempts);
      expect((await approve()).statusCode).toBe(202);
      expect(fetchReleases).toHaveBeenCalledTimes(attempts + 1);
      expect((await approve()).statusCode).toBe(409);
      const rows = await withOperatorRead(db, (tx) =>
        tx
          .select()
          .from(auditLog)
          .where(like(auditLog.target, `%${offer.id}%`)),
      );
      expect(rows.map((r) => [r.action, r.actorId])).toEqual([
        ['operator.stack_update.approved', op.id],
      ]);
    } finally {
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      env.STACK_CONFIG_REVISION = old;
      env.FLAGS_ON.pop();
      await age(new Date());
      await db.delete(stackUpdate);
    }
  });

  it('shows the real v0.4.0 release notes as plain headings and bullets after a failed release lookup expires', async () => {
    const body = readFileSync(new URL('../../../CHANGELOG.md', import.meta.url), 'utf8')
      .split(/^## /m)
      .find((entry) => entry.startsWith('[0.4.0]'));
    expect(body).toBeDefined();
    const releases = vi.fn(async () => Response.json([{ tag_name: 'v0.4.0', body: `## ${body}` }]));
    releases.mockResolvedValueOnce(new Response(null, { status: 429 }));
    const clock = vi.spyOn(Date, 'now');
    const start = Date.now() + 6 * 60_000;
    const read = async () => (await get(op, '/api/admin/stack/update')).json().latest;
    try {
      env.FLAGS_ON.push('console-update');
      vi.stubGlobal('fetch', releases);
      clock.mockReturnValue(start);
      expect(await read()).toBeNull();
      clock.mockReturnValue(start + 30_000);
      expect.soft(await read()).toBeNull();
      clock.mockReturnValue(start + 61_000);
      const { notes } = await read();
      expect(releases).toHaveBeenCalledTimes(2);
      expect(notes).toContain('0.4.0 (2026-11-23)\n\nFeatures\n• Hermes Agent');
      expect(notes).toContain('Fixes\n• api: the Stack page');
      expect(notes.match(/^• /gm)).toHaveLength(7);
      expect(notes).not.toMatch(/https?:|[#*[\]]|\b[a-f0-9]{7,40}\b|\(\)/);
    } finally {
      clock.mockRestore();
      vi.unstubAllGlobals();
      env.FLAGS_ON.pop();
    }
  });

  it('expires waiting console updates in the view, host poll and deploy guard, but keeps started work locked', async () => {
    const { exchange } = await import('../src/stack-update.ts');
    const path = '/api/admin/stack/update';
    const old = env.STACK_CONFIG_REVISION;
    const digest = `sha256:${'b'.repeat(64)}`;
    const offer = {
      id: randomUUID(),
      from: 'v1.0.0',
      version: 'v1.1.0',
      stack: 'a'.repeat(64),
      commit: 'b'.repeat(40),
      manifest: 'c'.repeat(64),
      images: { api: digest, worker: digest, web: digest },
    };
    const clock = vi.spyOn(Date, 'now');
    const start = Date.now();
    try {
      env.FLAGS_ON.push('console-update');
      env.STACK_CONFIG_REVISION = offer.stack;
      vi.stubEnv('STACK_RELEASE_VERSION', offer.from);
      vi.stubEnv('STACK_BACKUPS_ENABLED', '1');
      vi.stubGlobal('fetch', async () => Response.json([{ tag_name: offer.version }]));
      await exchange({ action: 'publish', report: { offer, reason: null, missing: [] } });
      expect((await post(op, path, offer)).statusCode).toBe(202);
      const [waiting] = await db.select().from(stackUpdate);
      clock.mockReturnValue(start + 4 * 60_000);
      expect((await get(op, path)).json()).toMatchObject({ phase: 'waiting', reason: 'offline' });
      expect(await exchange({ action: 'deploy' })).toEqual({ busy: true });
      clock.mockReturnValue(start + 11 * 60_000);
      expect.soft((await get(op, path)).json()).toMatchObject({
        phase: null,
        offer: null,
        result: { status: 'failed', reason: 'expired' },
      });
      await db.update(stackUpdate).set(waiting!);
      expect.soft(await exchange({ action: 'poll' })).toMatchObject({ phase: null });
      await db.update(stackUpdate).set(waiting!);
      // The deadline can pass between polling and taking the claim.
      await expect(
        exchange({ action: 'progress', id: offer.id, phase: 'backing-up' }),
      ).rejects.toThrow('update changed');
      await db.update(stackUpdate).set(waiting!);
      expect.soft(await exchange({ action: 'deploy' })).toEqual({});
      expect.soft((await db.select().from(stackUpdate))[0]?.phase).toBeNull();
      await db.update(stackUpdate).set({ ...waiting, phase: 'backing-up' });
      expect(await exchange({ action: 'deploy' })).toEqual({ busy: true });
      expect((await get(op, path)).json().phase).toBe('backing-up');
    } finally {
      clock.mockRestore();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
      env.STACK_CONFIG_REVISION = old;
      env.FLAGS_ON.pop();
      await db.delete(stackUpdate);
    }
  });

  it('approves a plan only with recent 2FA in this session and the same stack', async () => {
    expect(
      (await post(owner, '/api/admin/stack/plans', { request: 'We need a CRM' })).statusCode,
    ).toBe(403);
    const made = await post(op, '/api/admin/stack/plans', { request: 'We need a CRM' });
    expect(made.statusCode).toBe(201);
    const plan = made.json() as { id: string; status: string; current: boolean };
    expect(plan).toMatchObject({ status: 'drafting', current: true, actions: [] });
    const approve = (browser = op) => post(browser, `/api/admin/stack/plans/${plan.id}/approve`);
    expect((await approve()).statusCode).toBe(409); // still drafting

    // What the worker writes (services/worker-py/tests/test_stack.py covers the agent).
    const ready = (stackVersion = process.env.STACK_MODES ?? '') =>
      db
        .update(stackPlans)
        .set({ status: 'ready', actions: [{ component: 'crm', mode: 'install' }], stackVersion })
        .where(eq(stackPlans.id, plan.id));
    await ready('core:install');
    expect((await approve()).json()).toEqual({
      error: 'the stack changed since this plan was made: ask again',
    });
    await ready();
    const signedIn = (at: Date) =>
      db.update(session).set({ createdAt: at }).where(eq(session.userId, op.id));
    await signedIn(new Date(Date.now() - 20 * 60_000));
    expect((await approve()).statusCode).toBe(401);
    await signedIn(new Date());
    // Both sessions are fresh, but only one completed the second step.
    expect((await get(beforeEnrolment, '/api/admin/me')).statusCode).toBe(200);
    const unverified = await approve(beforeEnrolment);
    expect(unverified.statusCode).toBe(401);
    expect(unverified.json()).toEqual({
      error: 'approving needs a recent sign-in: sign in again, then approve',
    });
    const ok = await approve();
    expect(ok.json()).toMatchObject({ status: 'approved', current: true });
    expect((await approve()).statusCode).toBe(409); // once
    const list = (await get(op, '/api/admin/stack/plans')).json() as { id: string }[];
    expect(list[0]?.id).toBe(plan.id);
    const rows = await withOperatorRead(db, (tx) =>
      tx.select().from(auditLog).where(eq(auditLog.target, plan.id)),
    );
    expect(rows.map((r) => [r.action, r.actorId, r.orgId])).toEqual([
      ['operator.stack_plan.approved', op.id, null],
    ]);
  });

  it('adds from the catalog without the agent; the connect card seals keys; no keys to the agent', async () => {
    const { openSecret } = await import('../src/webhook-secret.ts');
    // A key in a request would reach the model: refused before any plan is made.
    const leak = await post(op, '/api/admin/stack/plans', {
      request: 'Connect our Twenty, key sk-proj-abcdefghijklmnopqrstu',
    });
    expect(leak.statusCode).toBe(400);
    expect(leak.json().error).toMatch(/connect card/);
    const mail = { request: 'Mail through smtps://mailer:hunter22@smtp.example.com:465' };
    expect((await post(op, '/api/admin/stack/plans', mail)).statusCode).toBe(400);
    const linear = { request: 'Use Linear with lin_api_fixture1234567890' };
    expect((await post(op, '/api/admin/stack/plans', linear)).statusCode).toBe(400);
    for (const bad of [
      { component: 'core', mode: 'skip' },
      { component: 'crm', mode: 'nope' },
      { component: 'nope', mode: 'install' },
      { component: 'n8n', mode: 'connect' },
    ]) {
      expect((await post(op, '/api/admin/stack/plans', bad)).statusCode).toBe(400);
    }
    const made = await post(op, '/api/admin/stack/plans', { component: 'crm', mode: 'connect' });
    expect(made.statusCode).toBe(201);
    const plan = made.json() as { id: string };
    expect(plan).toMatchObject({
      status: 'ready',
      request: 'Connect CRM (Twenty)',
      actions: [
        {
          component: 'crm',
          mode: 'connect',
          fields: [
            { key: 'TWENTY_API_URL', secret: false, entered: null },
            { key: 'TWENTY_API_KEY', secret: true, entered: null },
          ],
          offers: [{ name: 'Twenty Cloud', checked: expect.stringMatching(/^\d{4}-/) }],
        },
      ],
    });
    const enter = (values: object, component = 'crm') =>
      call(op, 'PUT', `/api/admin/stack/plans/${plan.id}/connect/${component}`, { values });
    expect(
      (await call(owner, 'PUT', `/api/admin/stack/plans/${plan.id}/connect/crm`, { values: {} }))
        .statusCode,
    ).toBe(403);
    expect((await enter({ TWENTY_API_URL: 'http://plain.example.com' })).statusCode).toBe(400);
    expect((await enter({ NOPE: 'x' })).statusCode).toBe(400);
    expect((await enter({ POSTHOG_KEY: 'phc_x' }, 'analytics')).statusCode).toBe(400);
    const ok = await enter({
      TWENTY_API_URL: 'https://crm.example.com',
      TWENTY_API_KEY: 'local-dev-twenty-key',
    });
    expect(ok.statusCode).toBe(200);
    expect(JSON.stringify(ok.json())).not.toContain('local-dev-twenty-key');
    expect(ok.json().actions[0].fields.map((f: { entered: string }) => f.entered)).toEqual([
      'https://crm.example.com',
      '…-key',
    ]);
    const [row] = await db.select().from(stackPlans).where(eq(stackPlans.id, plan.id));
    const cipher = row?.connect?.crm?.TWENTY_API_KEY?.cipher ?? '';
    expect(cipher).toMatch(/^v1:/);
    expect(openSecret(cipher, `stack-plan/${plan.id}/crm/TWENTY_API_KEY`)).toBe(
      'local-dev-twenty-key',
    );
    expect(() => openSecret(cipher, `stack-plan/${plan.id}/crm/OTHER`)).toThrow();
    // crm is not added (crm:skip in STACK_MODES of .env.example): removing it plans nothing.
    const same = await post(op, '/api/admin/stack/plans', { component: 'crm', mode: 'skip' });
    expect(same.statusCode).toBe(409);
  });

  it('claims an approved plan once across CLI processes and locks its connection fields', async () => {
    const made = await post(op, '/api/admin/stack/plans', { component: 'crm', mode: 'connect' });
    expect(made.statusCode).toBe(201);
    const plan = made.json() as { id: string };
    const enter = (values: object) =>
      call(op, 'PUT', `/api/admin/stack/plans/${plan.id}/connect/crm`, { values });
    expect(
      (
        await enter({
          TWENTY_API_URL: 'https://crm.example.com',
          TWENTY_API_KEY: 'local-dev-twenty-key',
        })
      ).statusCode,
    ).toBe(200);
    // Changed after approval: approved again before it can run.
    await db.update(stackPlans).set({ status: 'approved' }).where(eq(stackPlans.id, plan.id));
    const cli = stackCli;
    const approved = await cli('get', plan.id);
    const otherId = randomUUID();
    await db.insert(stackPlans).values({
      id: otherId,
      request: 'Another approved plan',
      status: 'approved',
      stackVersion: approved.stackVersion,
      actions: [{ component: 'crm', mode: 'install' }],
    });
    const other = await cli('get', otherId);
    const run = randomUUID();
    try {
      expect(await cli('claim', plan.id, run, approved.revision)).toMatchObject({
        status: 'applying',
        connect: {},
      });
      const conflicts = await Promise.allSettled([
        cli('claim', plan.id, randomUUID(), approved.revision),
        cli('claim', otherId, randomUUID(), other.revision),
        cli('applied', plan.id, randomUUID()),
      ]);
      for (const conflict of conflicts) {
        expect(conflict).toMatchObject({ status: 'rejected', reason: expect.any(Error) });
      }
      expect((await enter({ TWENTY_API_URL: 'https://other.example.com' })).statusCode).toBe(409);
      expect(await cli('release', plan.id, run)).toMatchObject({ status: 'approved' });
      expect(await cli('get', plan.id)).toMatchObject({ revision: approved.revision });
    } finally {
      await db.update(stackPlans).set({ applyRunId: null }).where(eq(stackPlans.id, plan.id));
      await db.delete(stackPlans).where(eq(stackPlans.id, otherId));
    }
    expect((await enter({ TWENTY_API_URL: 'https://other.example.com' })).json()).toMatchObject({
      status: 'ready',
    });
  }, 60_000); // Exercises the real SSH-side CLI across independent Node processes.

  it('stores the connection default as part of the approved plan', async () => {
    const created = await post(op, '/api/admin/stack/plans', {
      component: 'analytics',
      mode: 'connect',
    });
    expect(created.statusCode, created.body).toBe(201);
    const id = created.json().id;
    const input = await app.inject({
      method: 'PUT',
      url: `/api/admin/stack/plans/${id}/connect/analytics`,
      headers: { origin, cookie: op.cookie },
      payload: { values: { POSTHOG_KEY: 'phc_fixture_test_key' } },
    });
    expect(input.statusCode, input.body).toBe(200);
    const approved = await post(op, `/api/admin/stack/plans/${id}/approve`);
    expect(approved.statusCode, approved.body).toBe(200);
    const [stored] = await db.select().from(stackPlans).where(eq(stackPlans.id, id));
    expect(stored?.connect?.analytics?.POSTHOG_HOST).toEqual({ value: 'https://eu.i.posthog.com' });
    expect(
      (await post(op, '/api/admin/stack/plans', { component: 'llm', mode: 'connect' })).statusCode,
    ).toBe(400);
    const previousConnect = {
      analytics: { POSTHOG_KEY: stored!.connect!.analytics!.POSTHOG_KEY! },
    };
    const [legacy] = await db
      .update(stackPlans)
      .set({ connect: previousConnect })
      .where(eq(stackPlans.id, id))
      .returning();
    const revision = createHash('sha256')
      .update(
        JSON.stringify([
          legacy!.approvedAt,
          legacy!.approvedBy,
          legacy!.stackVersion,
          legacy!.actions,
          legacy!.connect,
          legacy!.stackVersion.split('\n')[0],
        ]),
      )
      .digest('hex');
    await expect(stackCli('get', id)).rejects.toThrow(/approval does not contain all catalog/);
    await expect(stackCli('claim', id, randomUUID(), revision)).rejects.toThrow(
      /approval does not contain all catalog/,
    );
  }, 30_000);

  it("connects the agents' model: offered pairs only, key sealed, recent sign-in, audited", async () => {
    await db.delete(platformAi);
    expect((await get(owner, '/api/admin/ai')).statusCode).toBe(403);
    const first = (await get(op, '/api/admin/ai')).json() as {
      connected: unknown;
      options: { provider: string; kind: string; models: string[] }[];
      logins: unknown;
    };
    expect(first.connected).toBeNull();
    expect(first.logins).toBeNull(); // no llm-cli in the test env: subscriptions not available
    const anthropic = first.options.find((o) => o.provider === 'anthropic');
    // one logo per vendor; the default model is the registry's first (Opus 5.5, GPT-6.1-sol)
    expect(anthropic).toMatchObject({ kind: 'key', brand: 'anthropic' });
    expect(anthropic?.models[0]).toBe('claude-opus-5-5');
    expect(first.options.find((o) => o.provider === 'openai')).toMatchObject({ brand: 'openai' });
    expect(first.options.find((o) => o.provider === 'codex_cli')).toMatchObject({
      kind: 'subscription',
      brand: 'openai',
      models: ['gpt-6.1-sol', 'gpt-6-astra'],
    });
    const put = (json: object) => call(op, 'PUT', '/api/admin/ai', json);
    const model = anthropic?.models[0] ?? '';
    expect((await put({ provider: 'anthropic', model: 'not-offered' })).statusCode).toBe(400);
    expect((await put({ provider: 'anthropic', model })).json()).toEqual({
      error: 'enter the API key',
    });
    expect((await put({ provider: 'codex_cli', model: 'gpt-6.1-sol' })).statusCode).toBe(400);
    const signedIn = (at: Date) =>
      db.update(session).set({ createdAt: at }).where(eq(session.userId, op.id));
    await signedIn(new Date(Date.now() - 20 * 60_000));
    const key = 'local-dev-anthropic-key-0123';
    expect((await put({ provider: 'anthropic', model, apiKey: key })).statusCode).toBe(401);
    await signedIn(new Date());
    expect((await put({ provider: 'anthropic', model, apiKey: key })).statusCode).toBe(200);
    const [row] = await db.select().from(platformAi);
    expect(row).toMatchObject({ provider: 'anthropic', model, apiKeyHint: '0123' });
    expect(row?.apiKey).toMatch(/^v1:/);
    expect(row?.apiKey).not.toContain(key);
    const after = (await get(op, '/api/admin/ai')).json() as { connected: object };
    expect(after.connected).toMatchObject({ provider: 'anthropic', model, keyHint: '0123' });
    expect(JSON.stringify(after)).not.toContain(key);
    // same vendor again, no model named (the console has no picker): the stored key stays
    expect((await put({ provider: 'anthropic' })).statusCode).toBe(200);
    expect((await db.select().from(platformAi))[0]?.apiKey).toBe(row?.apiKey);
    const audit = await withOperatorRead(db, (tx) =>
      tx.select().from(auditLog).where(eq(auditLog.action, 'operator.ai.connected')),
    );
    expect(audit.map((r) => [r.actorId, r.target])).toContainEqual([op.id, `anthropic/${model}`]);
    expect(JSON.stringify(audit)).not.toContain(key);
    expect((await call(op, 'DELETE', '/api/admin/ai')).statusCode).toBe(200);
    expect(await db.select().from(platformAi)).toEqual([]);
  });

  it('reads only known modes from STACK_MODES', async () => {
    const { parseModes } = await import('../src/routes/admin-stack.ts');
    expect([...parseModes('crm:install, s3:bogus,,vault:skip,:connect')]).toEqual([
      ['crm', 'install'],
      ['vault', 'skip'],
    ]);
    expect(parseModes(undefined).size).toBe(0);
  });
});

describe('organizations', () => {
  it('lists and shows an organization; viewing it is audit-logged', async () => {
    const list = await get(op, `/api/admin/orgs?q=${org.slug}`);
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({
      total: 1,
      items: [{ id: org.id, members: 1, planId: 'free', suspended: false }],
    });
    expect(list.json().items[0].llmSpend).toEqual(
      expect.arrayContaining([expect.objectContaining({ spent: 0, limit: 1 })]),
    );
    const detail = await get(op, `/api/admin/orgs/${org.id}`);
    expect(detail.statusCode).toBe(200);
    expect(detail.json()).toMatchObject({
      members: [{ userId: owner.id, role: 'owner', twoFactor: true }],
      usage: { seats: { used: 1, limit: 3, max: 5 } },
      subscription: null,
    });
    const viewed = await operatorRows(org.id, 'operator.org.viewed');
    expect(viewed).toHaveLength(1);
    expect(viewed[0]).toMatchObject({ actorId: op.id });
    expect((await get(op, `/api/admin/orgs/${randomUUID()}`)).statusCode).toBe(404);
  });

  it('suspend blocks the org for sessions and API keys; unsuspend restores it', async () => {
    const created = await post(owner, '/api/api-keys', {
      name: 'ci',
      scopes: ['projects:read'],
      expiresInDays: null,
    });
    expect(created.statusCode).toBe(201);
    const bearer = { authorization: `Bearer ${created.json().key}` };
    expect((await get(null, '/api/projects', bearer)).statusCode).toBe(200);

    // A reason is required.
    expect((await post(op, `/api/admin/orgs/${org.id}/suspend`, {})).statusCode).toBe(400);
    expect(
      (await post(op, `/api/admin/orgs/${org.id}/suspend`, { reason: 'chargeback fraud' }))
        .statusCode,
    ).toBe(204);
    expect(
      (await post(op, `/api/admin/orgs/${org.id}/suspend`, { reason: 'again' })).statusCode,
    ).toBe(409);

    const blocked = { error: 'organization suspended' };
    expect((await get(owner, '/api/projects')).json()).toEqual(blocked);
    expect((await get(null, '/api/projects', bearer)).json()).toEqual(blocked);
    const enter = await post(owner, '/api/auth/organization/set-active', {
      organizationId: org.id,
    });
    expect(enter.statusCode).toBe(403);
    expect(enter.json()).toMatchObject({ code: 'ORG_SUSPENDED' });
    // The reason is internal: the organization never sees it.
    expect(JSON.stringify((await get(owner, '/api/projects')).json())).not.toContain('chargeback');

    // Data-subject rights outlive the suspension (docs/admin.md): export and deletion still work.
    const exported = await post(owner, '/api/privacy/org/export');
    expect(exported.statusCode, exported.body).toBe(202);
    expect((await post(owner, '/api/privacy/user/export')).statusCode).toBe(202);
    const deletion = await post(owner, '/api/privacy/org/deletion');
    expect(deletion.statusCode, deletion.body).toBe(202);
    expect(
      (await post(owner, `/api/privacy/org/requests/${deletion.json().id}/cancel`)).statusCode,
    ).toBe(200);
    expect((await get(owner, '/api/privacy/org/requests')).statusCode).toBe(200);

    const [row] = await operatorRows(org.id, 'operator.org.suspended');
    expect(row).toMatchObject({ actorId: op.id, reason: 'chargeback fraud', target: org.id });

    expect(
      (await post(op, `/api/admin/orgs/${org.id}/unsuspend`, { reason: 'resolved' })).statusCode,
    ).toBe(204);
    expect((await get(owner, '/api/projects')).statusCode).toBe(200);
    expect((await get(null, '/api/projects', bearer)).statusCode).toBe(200);
    expect(await operatorRows(org.id, 'operator.org.unsuspended')).toHaveLength(1);
  });

  it('overrides limits within config/plans.json only', async () => {
    const patch = (body: object) => call(op, 'PATCH', `/api/admin/orgs/${org.id}/limits`, body);
    expect((await patch({ seats: 4 })).statusCode).toBe(400); // no reason
    expect((await patch({ reason: 'trial', seats: 4, projects: 9 })).statusCode).toBe(204);
    expect((await get(owner, '/api/billing')).json().usage).toMatchObject({
      seats: { limit: 4 },
      projects: { limit: 9 },
    });
    // Free plan: limitsMax seats 5; the LLM limit cannot be raised (llmLimitRaise false).
    expect((await patch({ reason: 'trial', seats: 6 })).json().error).toMatch(/at most 5 seats/);
    expect(
      (await patch({ reason: 'trial', llmSpend: { currency: 'USD', amount: 1 } })).json().error,
    ).toMatch(/does not allow changing the LLM limit/);
    expect((await patch({ reason: 'back to plan', seats: null, projects: null })).statusCode).toBe(
      204,
    );
    expect((await get(owner, '/api/billing')).json().usage.seats.limit).toBe(3);
    const rows = await operatorRows(org.id, 'operator.limits.changed');
    expect(rows.map((r) => r.target).sort()).toEqual([
      'seats=4 projects=9',
      'seats=plan projects=plan',
    ]);
    expect(rows.every((r) => r.actorId === op.id && r.reason)).toBe(true);
  });
});

describe('users', () => {
  it('revokes all sessions of a user', async () => {
    const u = await signUp();
    const uOrg = await createOrg(u);
    expect((await get(u, '/api/auth/get-session')).json()).not.toBeNull();
    expect((await post(op, `/api/admin/users/${u.id}/revoke-sessions`, {})).statusCode).toBe(400);
    expect(
      (await post(op, `/api/admin/users/${u.id}/revoke-sessions`, { reason: 'stolen laptop' }))
        .statusCode,
    ).toBe(204);
    expect((await get(u, '/api/auth/get-session')).json()).toBeNull();
    expect(await operatorRows(uOrg.id, 'operator.user.sessions_revoked')).toMatchObject([
      { actorId: op.id, target: u.id, reason: 'stolen laptop' },
    ]);
    const detail = (await get(op, `/api/admin/users/${u.id}`)).json();
    expect(detail).toMatchObject({ id: u.id, sessions: [], memberships: [{ orgId: uOrg.id }] });
    expect(detail.operatorActions).toMatchObject([{ action: 'operator.user.sessions_revoked' }]);
  });

  it('a user without org gets a platform audit row', async () => {
    const u = await signUp();
    expect(
      (await post(op, `/api/admin/users/${u.id}/revoke-sessions`, { reason: 'stolen laptop' }))
        .statusCode,
    ).toBe(204);
    const rows = await withOperatorRead(db, (tx) =>
      tx
        .select()
        .from(auditLog)
        .where(and(eq(auditLog.target, u.id), like(auditLog.action, 'operator.%'))),
    );
    expect(rows).toMatchObject([
      { orgId: null, action: 'operator.user.sessions_revoked', actorId: op.id },
    ]);
    expect((await get(op, `/api/admin/users?q=${u.email}`)).json()).toMatchObject({
      total: 1,
      items: [{ id: u.id, emailVerified: true, orgs: 0 }],
    });
  });
});

describe('view as user (impersonation)', () => {
  it('is read-only, time-boxed, audit-logged in the user org, and ends cleanly', async () => {
    const browser = { cookie: op.cookie };
    expect((await post(browser, `/api/admin/users/${owner.id}/impersonate`, {})).statusCode).toBe(
      400,
    );
    expect(
      (await post(browser, `/api/admin/users/${op.id}/impersonate`, { reason: 'self' })).statusCode,
    ).toBe(403); // never another operator (or oneself)
    const started = await post(browser, `/api/admin/users/${owner.id}/impersonate`, {
      reason: 'ticket 42: projects page empty',
      orgId: org.id,
    });
    expect(started.statusCode).toBe(200);
    const minutes = (new Date(started.json().expiresAt).getTime() - Date.now()) / 60_000;
    expect(minutes).toBeGreaterThan(25);
    expect(minutes).toBeLessThanOrEqual(30);

    const s = (await get(browser, '/api/auth/get-session')).json();
    expect(s).toMatchObject({
      user: { id: owner.id },
      session: { impersonatedBy: op.id, activeOrganizationId: org.id },
    });
    // Reads work, as the user sees them.
    expect((await get(browser, '/api/projects')).statusCode).toBe(200);
    expect((await get(browser, '/api/billing')).statusCode).toBe(200);
    // No change of any kind: our routes and Better Auth's.
    const readOnly = 'read-only while viewing as a user';
    expect((await post(browser, '/api/projects', { name: 'x' })).json()).toEqual({
      error: readOnly,
    });
    expect(
      (await call(browser, 'PUT', '/api/security/policy', { requireTwoFactor: false })).json(),
    ).toEqual({
      error: readOnly,
    });
    for (const url of [
      '/api/auth/organization/update',
      '/api/auth/update-user',
      '/api/auth/two-factor/disable',
    ]) {
      const res = await post(browser, url, { data: { name: 'x' }, name: 'x' });
      expect(res.statusCode, url).toBe(403);
      expect(res.json()).toMatchObject({ code: 'READ_ONLY' });
    }
    // Main's privacy routes too: no export or deletion in the user's name (one shared guard).
    const requests = async () =>
      (await get(browser, '/api/privacy/user/requests')).json().length +
      (await get(browser, '/api/privacy/org/requests')).json().length;
    const before = await requests();
    for (const url of [
      '/api/privacy/user/export',
      '/api/privacy/user/deletion',
      '/api/privacy/org/export',
      '/api/privacy/org/deletion',
    ]) {
      const res = await post(browser, url);
      expect(res.statusCode, url).toBe(403);
      expect(res.json(), url).toEqual({ error: readOnly });
    }
    expect(await requests()).toBe(before);
    // Not an operator while viewing as someone else, and no support identity in their name.
    expect((await get(browser, '/api/admin/me')).statusCode).toBe(403);
    expect((await get(browser, '/api/support/identity')).statusCode).toBe(403);

    const [startRow] = await operatorRows(org.id, 'operator.impersonation.started');
    expect(startRow).toMatchObject({
      actorId: op.id,
      target: owner.id,
      reason: 'ticket 42: projects page empty',
    });
    // The end is on record from the start: no cleanup job needed when the session just expires.
    expect(startRow?.expiresAt?.toISOString()).toBe(started.json().expiresAt);

    const stopped = await post(browser, '/api/impersonation/stop');
    expect(stopped.json()).toEqual({ userId: owner.id });
    expect((await get(browser, '/api/admin/me')).json()).toMatchObject({ id: op.id });
    expect(await operatorRows(org.id, 'operator.impersonation.ended')).toHaveLength(1);
    // The user's own session list never shows the operator's session.
    const own = await get(owner, '/api/auth/list-sessions');
    expect(own.json().every((x: { impersonatedBy?: string }) => !x.impersonatedBy)).toBe(true);
  });
});

describe('the RLS exception is limited to the operator console', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      if (f === 'node_modules' || f === '.venv') return [];
      return statSync(p).isDirectory() ? files(p) : [p];
    });
  const root = new URL('../../../', import.meta.url).pathname;
  const sources = [
    ...files(join(root, 'apps/api/src')),
    ...files(join(root, 'packages/db/src')),
    ...files(join(root, 'services/worker-py/worker')),
  ].map((p) => [p.slice(root.length), readFileSync(p, 'utf8')] as const);

  it('only the console routes read through withOperatorRead', () => {
    const callers = sources.filter(([, src]) => /withOperatorRead\(/.test(src)).map(([p]) => p);
    expect(callers.sort()).toEqual([
      'apps/api/src/routes/admin-orgs.ts',
      'apps/api/src/routes/admin-users.ts',
    ]);
  });

  it('nothing else switches roles or names the operator role', () => {
    const hits = sources
      .filter(([, src]) =>
        /app_operator_(read|audit)|OPERATOR_READ_ROLE|PLATFORM_AUDIT_ROLE|\bset\s+(local\s+)?role\b/i.test(
          src,
        ),
      )
      .map(([p]) => p);
    expect(hits.sort()).toEqual([
      'apps/api/src/db.ts',
      'packages/db/src/index.ts',
      'packages/db/src/migrate.ts',
      'packages/db/src/schema.ts', // the platform_audit policy's role
    ]);
  });

  it('only the console writes org-less audit rows (withPlatformAudit)', () => {
    const callers = sources.filter(([, src]) => /withPlatformAudit\(/.test(src)).map(([p]) => p);
    expect(callers.sort()).toEqual([
      'apps/api/src/routes/admin-common.ts',
      'packages/db/src/index.ts', // its definition
    ]);
  });
});

describe('rewards waiting for operators (docs/growth.md)', () => {
  it('shows pending_manual grants on the org page until an operator marks them applied', async () => {
    const [g] = await withOrg(db, org.id, (tx) =>
      tx
        .insert(rewardGrants)
        .values({
          orgId: org.id,
          ruleId: 'team-invite',
          subject: randomUUID(),
          status: 'pending_manual',
          via: 'manual',
          reward: { kind: 'balance_credit', amount: '5.00', currency: 'USD' },
          idempotencyKey: 'reward-x',
        })
        .returning(),
    );
    const pending = async () =>
      ((await get(op, `/api/admin/orgs/${org.id}`)).json().pendingRewards as { key: string }[]).map(
        (r) => r.key,
      );
    expect(await pending()).toContain('reward-x');
    const mark = () =>
      post(op, `/api/admin/orgs/${org.id}/rewards/${g!.id}/applied`, {
        reason: 'credit note CN-1',
      });
    expect((await mark()).statusCode).toBe(204);
    expect(await pending()).not.toContain('reward-x');
    expect((await mark()).statusCode).toBe(404);
    expect((await operatorRows(org.id, 'operator.reward.applied'))[0]).toMatchObject({
      target: g!.id,
      reason: 'credit note CN-1',
    });

    // A reservation stuck for over an hour shows too, and can be released (frees the cap).
    const [stuck] = await withOrg(db, org.id, (tx) =>
      tx
        .insert(rewardGrants)
        .values({
          orgId: org.id,
          ruleId: 'team-invite',
          subject: randomUUID(),
          status: 'reserved',
          reward: { kind: 'balance_credit', amount: '5.00', currency: 'USD' },
          idempotencyKey: 'reward-stuck',
          createdAt: new Date(Date.now() - 2 * 3600_000),
        })
        .returning(),
    );
    expect(await pending()).toContain('reward-stuck');
    const release = () =>
      post(op, `/api/admin/orgs/${org.id}/rewards/${stuck!.id}/release`, { reason: 'stuck' });
    expect((await release()).statusCode).toBe(204);
    expect(await pending()).not.toContain('reward-stuck');
    expect((await release()).statusCode).toBe(404);
  });
});
