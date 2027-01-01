// Staff single sign-on (docs/sso.md): the app as the tools' OpenID Connect provider. The whole
// authorization code flow as a tool runs it, per-tool tokens, closed client management.
import { createHash, createPublicKey, randomBytes, randomUUID, verify } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import type { LightMyRequestResponse } from 'fastify';
import * as OTPAuth from 'otpauth';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

// Env is read once at import: the operator list and one tool client, before the app loads.
const opEmail = `sso-op-${randomUUID()}@example.com`;
process.env.OPERATOR_EMAILS = opEmail;
process.env.FLAGS_ON = [process.env.FLAGS_ON, 'staff-tool-access'].filter(Boolean).join(',');
const secret = 'local-dev-grafana-sso-secret';
const redirectUri = 'http://localhost:3001/login/generic_oauth';
process.env.SSO_GRAFANA_SECRET = secret;
process.env.SSO_GRAFANA_REDIRECT_URIS = redirectUri;
const vaultRedirect = 'http://localhost:8223/identity/connect/oidc-signin';
process.env.SSO_VAULTWARDEN_SECRET = secret;
process.env.SSO_VAULTWARDEN_REDIRECT_URIS = vaultRedirect;
const gateRedirect = 'http://localhost:4180/oauth2/callback';
process.env.SSO_OAUTH2_PROXY_SECRET = secret;
process.env.SSO_OAUTH2_PROXY_REDIRECT_URIS = gateRedirect;
const staffGate = 'staff-agent-gate';
const staffRedirect = 'http://workspace.localhost/oauth2/callback';
const staffOrgId = randomUUID();
const staffIds = [randomUUID(), randomUUID()] as const;
const membershipIds = [randomUUID(), randomUUID()] as const;
const legacyUserId = randomUUID();
const legacyToken = randomBytes(32).toString('hex');
const projectTokens = [randomBytes(32).toString('hex'), randomBytes(32).toString('hex')];
const sharedProjectId = randomUUID();
const launchBrief = 'Launch target: 7 approved listings.';
const publishedUpdate = 'Five approved listings. Two remain before launch.';
const privateProjectId = randomUUID();
const otherOrgId = randomUUID();
const outsideProjectId = randomUUID();
const sharedTableId = randomUUID();
const firstTableId = randomUUID();
const outsideTableId = randomUUID();
const inconsistentTableId = randomUUID();
const binaryTableId = randomUUID();
const largeTableId = randomUUID();
const wideProjectId = randomUUID();
const wideTableIds = Array.from({ length: 12 }, () => randomUUID());
const tableCsv = 'stage,count\napproved,5\n';
process.env.SSO_STAFF_AGENT_GATE_SECRET = secret;
process.env.SSO_STAFF_AGENT_GATE_REDIRECT_URIS = staffRedirect;
process.env.STAFF_AGENT_SEATS = JSON.stringify({
  orgId: staffOrgId,
  seats: {
    [staffIds[0]]: { name: 'first', membershipId: membershipIds[0] },
    [staffIds[1]]: { name: 'second', membershipId: membershipIds[1] },
    [legacyUserId]: 'legacy',
  },
  projectReads: Object.fromEntries([
    [
      createHash('sha256').update(legacyToken).digest('hex'),
      { userId: legacyUserId, projectIds: [sharedProjectId] },
    ],
    ...projectTokens.map((value, index) => [
      createHash('sha256').update(value).digest('hex'),
      {
        userId: staffIds[index],
        membershipId: membershipIds[index],
        projectIds: [
          sharedProjectId,
          outsideProjectId,
          ...(index === 0 ? [privateProjectId, wideProjectId] : []),
        ],
        draftProjectIds: index === 0 ? [sharedProjectId, outsideProjectId] : [],
        tableIds: [
          sharedTableId,
          outsideTableId,
          inconsistentTableId,
          ...(index === 0 ? [firstTableId, binaryTableId, largeTableId, ...wideTableIds] : []),
        ],
      },
    ]),
  ]),
});
const { buildApp } = await import('../src/app.ts');
const { db, pool } = await import('../src/db.ts');
const {
  attachments,
  auditLog,
  oauthRefreshToken,
  staffToolGrants,
  withOperatorRead,
  user,
  member: orgMember,
  organization,
  projects,
  staffProjectDrafts,
  withOrg,
} = await import('@app/db');
const { ensureBucket, presignUpload } = await import('../src/s3.ts');
const { eq, like } = await import('drizzle-orm');
const { allowedOrigins, env } = await import('../src/env.ts');
const { closeTemporal } = await import('../src/temporal.ts');
const { syncSsoClients } = await import('../src/sso.ts');
const { StaffDraftReceipt, StaffProject, StaffSourceSearch, staffWorkspaceAssignments } =
  await import('../src/staff-sso.ts');
const { cookieOf, signUp } = await import('./sign-in.ts');

const app = await buildApp();
const origin = allowedOrigins[0]!;
const sourceErrors: Error[] = [];
app.addHook('onError', async (req, _reply, error) => {
  if (req.url === '/api/staff-agents/sources/search') sourceErrors.push(error);
});

afterAll(async () => {
  await app.close();
  await closeTemporal();
  await pool.end();
});

const authorize = (cookie: string, params: Record<string, string> = {}) =>
  app.inject({
    method: 'GET',
    url: `/api/auth/oauth2/authorize?${new URLSearchParams({
      response_type: 'code',
      client_id: 'grafana',
      redirect_uri: redirectUri,
      scope: 'openid email profile groups',
      state: 'st-1',
      nonce: 'n-1',
      ...params,
    })}`,
    headers: { origin, accept: 'text/html', ...(cookie && { cookie }) },
  });

const location = (res: LightMyRequestResponse) =>
  new URL(String(res.headers.location ?? JSON.parse(res.body || '{}').url), env.BETTER_AUTH_URL);

const exchange = (params: Record<string, string>, client = 'grafana') =>
  app.inject({
    method: 'POST',
    url: '/api/auth/oauth2/token',
    headers: {
      authorization: `Basic ${Buffer.from(`${client}:${secret}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    payload: new URLSearchParams(params).toString(),
  });
const token = (code: string, client = 'grafana', redirect = redirectUri) =>
  exchange({ grant_type: 'authorization_code', code, redirect_uri: redirect }, client);

const refresh = (value: string, client = 'grafana') =>
  exchange({ grant_type: 'refresh_token', refresh_token: value }, client);

const part = (jwt: string, i: number) =>
  JSON.parse(Buffer.from(jwt.split('.')[i]!, 'base64url').toString());

async function staffTools(key: string) {
  const client = new Client({ name: 'staff-fixture', version: '1.0.0' });
  const transport = new StreamableHTTPClientTransport(new URL('/mcp', origin), {
    requestInit: { headers: { authorization: `Bearer ${key}` } },
    fetch: async (url, init) => {
      const res = await app.inject({
        method: (init?.method ?? 'GET') as 'POST',
        url: new URL(url).pathname,
        headers: Object.fromEntries(new Headers(init?.headers)),
        ...(init?.body && { payload: init.body as string }),
      });
      const headers = new Headers();
      for (const [name, value] of Object.entries(res.headers)) {
        if (value !== undefined) headers.set(name, String(value));
      }
      return new Response(res.rawPayload.length ? new Uint8Array(res.rawPayload) : null, {
        status: res.statusCode,
        headers,
      });
    },
  });
  await client.connect(transport);
  return client;
}

let operator = '';
let operatorId = '';
let oldOperator = '';
/** Two-factor as the operator console requires it (enrolment itself is tested in mfa.test.ts). */
const setTwoFactor = (on: boolean) =>
  db.update(user).set({ twoFactorEnabled: on }).where(eq(user.id, operatorId));
let member = '';
let memberId = '';
let memberEmail = '';
async function enroll(cookie: string) {
  const post = (path: string, payload: object) =>
    app.inject({
      method: 'POST',
      url: `/api/auth/two-factor/${path}`,
      payload,
      headers: { origin, cookie },
    });
  const enable = await post('enable', {});
  expect(enable.statusCode, enable.body).toBe(200);
  const totp = OTPAuth.URI.parse(enable.json().totpURI) as OTPAuth.TOTP;
  const verify = await post('verify-totp', { code: totp.generate() });
  expect(verify.statusCode, verify.body).toBe(200);
  return cookieOf(verify);
}
beforeAll(async () => {
  await syncSsoClients();
  const op = await signUp(app, opEmail);
  oldOperator = op.cookie;
  operator = await enroll((await signUp(app, opEmail)).cookie);
  operatorId = op.id;
  // ORGFOLD-168: SSO works before role promotion. A global sync here demotes other suites' operators.
  expect((await db.select().from(user).where(eq(user.id, operatorId)))[0]?.role).toBe('user');
  const person = await signUp(app);
  member = person.cookie;
  memberId = person.id;
  memberEmail = person.email;
});

describe('staff single sign-on', () => {
  it('publishes OpenID Connect discovery with RS256 keys', async () => {
    const res = await app.inject({ url: '/api/auth/.well-known/openid-configuration' });
    expect(res.statusCode, res.body).toBe(200);
    const d = res.json();
    expect(d.issuer).toBeTruthy();
    expect(d.id_token_signing_alg_values_supported).toContain('RS256');
    expect(d.scopes_supported).toContain('groups');
    const jwks = await app.inject({ url: new URL(d.jwks_uri).pathname });
    expect(jwks.statusCode).toBe(200);
    expect(jwks.json().keys[0].kty).toBe('RSA');
  });

  it('identifies the live membership gate before a staff session is authorized', async () => {
    const res = await app.inject({ url: '/internal/staff-agents/first/check' });
    expect(res.statusCode).toBe(401);
    expect(res.headers['x-orgfold-staff-access']).toBe('membership-v1');
  });

  it('rejects opaque grants and refreshes after the operator disables two-factor', async () => {
    const login = await authorize(operator, { scope: 'openid email profile offline_access' });
    const active = await token(location(login).searchParams.get('code')!);
    expect(active.statusCode, active.body).toBe(200);
    const refreshToken = active.json().refresh_token;
    expect(refreshToken).toBeTruthy();
    await setTwoFactor(false);
    try {
      const opaque = location(await authorize(operator, { scope: 'profile' }));
      const t = await token(opaque.searchParams.get('code')!);
      expect(t.statusCode, t.body).toBe(403);
      const denied = await refresh(refreshToken);
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.json().access_token).toBeUndefined();
    } finally {
      await setTwoFactor(true);
    }
  });

  it('gives an operator a signed id token and userinfo with the operators group', async () => {
    const res = await authorize(operator);
    const back = location(res);
    expect(`${back.origin}${back.pathname}`).toBe(redirectUri);
    expect(back.searchParams.get('state')).toBe('st-1');
    const code = back.searchParams.get('code')!;
    expect(code).toBeTruthy();

    const t = await token(code);
    expect(t.statusCode, t.body).toBe(200);
    const { id_token, access_token } = t.json();
    const claims = part(id_token, 1);
    expect(claims).toMatchObject({ aud: 'grafana', nonce: 'n-1', groups: ['operators'] });

    // Verified the way a tool does: the key from JWKS by kid, RS256 over header.payload.
    const { kid } = part(id_token, 0);
    const jwk = (await app.inject({ url: '/api/auth/jwks' }))
      .json()
      .keys.find((k: { kid: string }) => k.kid === kid);
    const [h, p, sig] = id_token.split('.');
    const ok = verify(
      'RSA-SHA256',
      Buffer.from(`${h}.${p}`),
      createPublicKey({ key: jwk, format: 'jwk' }),
      Buffer.from(sig, 'base64url'),
    );
    expect(ok).toBe(true);

    const info = await app.inject({
      url: '/api/auth/oauth2/userinfo',
      headers: { authorization: `Bearer ${access_token}` },
    });
    expect(info.statusCode, info.body).toBe(200);
    expect(info.json()).toMatchObject({ email: opEmail, groups: ['operators'] });
  });

  it('issues no token to a user who is not an operator', async () => {
    const res = await authorize(member);
    // The code is issued (the session is valid), the token is not: the issuance hook refuses it.
    const code = location(res).searchParams.get('code')!;
    const t = await token(code);
    expect(t.statusCode, t.body).toBe(403);
    expect(t.json().id_token).toBeUndefined();
  });

  it('grants and revokes an existing user through Stack, scoped to a single tool', async () => {
    const path = `/api/admin/stack/access/${memberId}`;
    const settings = (cookie: string) => app.inject({ url: path, headers: { origin, cookie } });
    const setRole = (cookie: string, role: 'member' | 'admin' | null, tool = 'grafana') =>
      app.inject({
        method: 'PUT',
        url: `${path}/${tool}`,
        headers: { origin, cookie },
        payload: { role },
      });
    const getToken = async (params: Record<string, string> = {}) => {
      const code = location(await authorize(member, params)).searchParams.get('code');
      expect(code).toBeTruthy();
      return token(code!, params.client_id, params.redirect_uri);
    };

    expect((await settings(member)).statusCode).toBe(403);
    expect((await setRole(member, 'admin')).statusCode).toBe(403);
    expect((await setRole(oldOperator, 'admin')).statusCode).toBe(403);
    expect((await setRole(operator, 'member', 'oauth2-proxy')).statusCode).toBe(404);
    expect((await setRole(operator, 'member')).statusCode).toBe(200);
    expect((await settings(operator)).json()).toEqual({
      operator: false,
      tools: [
        {
          id: 'grafana',
          name: 'Grafana',
          connected: true,
          roles: ['member', 'admin'],
          role: 'member',
        },
        {
          id: 'vaultwarden',
          name: 'Vaultwarden',
          connected: true,
          roles: ['member'],
          role: null,
        },
      ],
    });
    expect((await getToken()).statusCode).toBe(403); // access still requires 2FA
    const oldSession = member;
    member = await enroll((await signUp(app, memberEmail)).cookie);
    const oldCode = location(await authorize(oldSession)).searchParams.get('code');
    expect(oldCode).toBeTruthy();
    expect((await token(oldCode!)).statusCode).toBe(403);
    expect(
      (await getToken({ client_id: 'oauth2-proxy', redirect_uri: gateRedirect })).statusCode,
    ).toBe(403);

    const granted = await getToken({ scope: 'openid email profile groups offline_access' });
    expect(granted.statusCode, granted.body).toBe(200);
    const credentials = granted.json();
    expect(part(credentials.id_token, 1)).toMatchObject({
      aud: 'grafana',
      groups: ['staff'],
      tool_role: 'member',
    });
    const userInfo = () =>
      app.inject({
        url: '/api/auth/oauth2/userinfo',
        headers: { authorization: `Bearer ${credentials.access_token}` },
      });
    expect((await userInfo()).json()).toMatchObject({
      groups: ['staff'],
      tool_role: 'member',
      email_verified: true,
    });
    const flagsOn = [...env.FLAGS_ON];
    const flagsOff = [...env.FLAGS_OFF];
    env.FLAGS_ON.splice(
      0,
      env.FLAGS_ON.length,
      ...flagsOn.filter((flag) => flag !== 'staff-tool-access'),
    );
    env.FLAGS_OFF.push('staff-tool-access');
    try {
      expect((await setRole(operator, 'admin')).statusCode).toBe(404);
      expect((await getToken()).statusCode).toBe(403);
      expect((await userInfo()).statusCode).toBe(403);
      expect(
        (await exchange({ grant_type: 'refresh_token', refresh_token: credentials.refresh_token }))
          .statusCode,
      ).toBe(403);
    } finally {
      env.FLAGS_ON.splice(0, env.FLAGS_ON.length, ...flagsOn);
      env.FLAGS_OFF.splice(0, env.FLAGS_OFF.length, ...flagsOff);
    }
    expect((await setRole(operator, 'admin')).statusCode).toBe(200);
    expect(part((await getToken()).json().id_token, 1)).toMatchObject({
      tool_role: 'admin',
      groups: ['staff'],
    });

    expect((await setRole(operator, null)).statusCode).toBe(200);
    expect((await getToken({ scope: 'email' })).statusCode).toBe(403);
    expect((await getToken()).statusCode).toBe(403);
    expect((await userInfo()).statusCode).toBe(403);
    const refresh = () =>
      exchange({ grant_type: 'refresh_token', refresh_token: credentials.refresh_token });
    expect((await refresh()).statusCode).toBe(400);
    expect((await setRole(operator, 'member')).statusCode).toBe(200);
    expect((await refresh()).statusCode).toBe(400);
    const audit = await withOperatorRead(db, (tx) =>
      tx
        .select({ action: auditLog.action, actorId: auditLog.actorId, target: auditLog.target })
        .from(auditLog)
        .where(like(auditLog.target, `${memberId}:grafana%`)),
    );
    expect(audit).toEqual(
      expect.arrayContaining([
        {
          action: 'operator.staff_tool.grant',
          actorId: operatorId,
          target: `${memberId}:grafana:member`,
        },
        {
          action: 'operator.staff_tool.grant',
          actorId: operatorId,
          target: `${memberId}:grafana:admin`,
        },
        {
          action: 'operator.staff_tool.revoke',
          actorId: operatorId,
          target: `${memberId}:grafana`,
        },
      ]),
    );
  });

  it('limits Vaultwarden to member sign-in and revokes only that tool', async () => {
    const person = await signUp(app);
    const path = `/api/admin/stack/access/${person.id}`;
    const setRole = (tool: string, role: 'member' | 'admin' | null) =>
      app.inject({
        method: 'PUT',
        url: `${path}/${tool}`,
        headers: { origin, cookie: operator },
        payload: { role },
      });
    const issue = async (cookie: string, client = 'vaultwarden', redirect = vaultRedirect) => {
      const code = location(
        await authorize(cookie, {
          client_id: client,
          redirect_uri: redirect,
          scope: 'openid email profile offline_access',
        }),
      ).searchParams.get('code');
      expect(code).toBeTruthy();
      return token(code!, client, redirect);
    };
    const info = (value: string) =>
      app.inject({
        url: '/api/auth/oauth2/userinfo',
        headers: { authorization: `Bearer ${value}` },
      });

    expect((await setRole('vaultwarden', 'admin')).statusCode).toBe(400);
    expect((await setRole('vaultwarden', 'member')).statusCode).toBe(200);
    expect((await issue(person.cookie)).statusCode).toBe(403);
    const cookie = await enroll(person.cookie);
    expect((await issue(cookie, 'grafana', redirectUri)).statusCode).toBe(403);
    const granted = await issue(cookie);
    expect(granted.statusCode, granted.body).toBe(200);
    const credentials = granted.json();
    expect(part(credentials.id_token, 1)).toMatchObject({
      aud: 'vaultwarden',
      groups: ['staff'],
      tool_role: 'member',
    });
    expect((await info(credentials.access_token)).statusCode).toBe(200);
    const renewed = await refresh(credentials.refresh_token, 'vaultwarden');
    expect(renewed.statusCode, renewed.body).toBe(200);

    expect((await setRole('grafana', 'member')).statusCode).toBe(200);
    const grafana = await issue(cookie, 'grafana', redirectUri);
    expect(grafana.statusCode, grafana.body).toBe(200);
    expect((await setRole('vaultwarden', null)).statusCode).toBe(200);
    expect((await issue(cookie)).statusCode).toBe(403);
    expect((await info(credentials.access_token)).statusCode).toBe(403);
    expect((await refresh(renewed.json().refresh_token, 'vaultwarden')).statusCode).toBe(400);
    expect((await info(grafana.json().access_token)).statusCode).toBe(200);
    expect((await refresh(grafana.json().refresh_token)).statusCode).toBe(200);
  });

  it('lets an operator remove a listed operator’s previous explicit grant', async () => {
    const issued = await token(
      location(
        await authorize(operator, { scope: 'openid email profile offline_access' }),
      ).searchParams.get('code')!,
    );
    expect(issued.statusCode, issued.body).toBe(200);
    await db
      .insert(staffToolGrants)
      .values({ userId: operatorId, toolId: 'grafana', role: 'admin' });
    const path = `/api/admin/stack/access/${operatorId}`;
    const headers = { origin, cookie: operator };
    const listed = await app.inject({ url: path, headers });
    expect(listed.json()).toMatchObject({
      operator: true,
      tools: [{ id: 'grafana', role: 'admin' }],
    });
    const setRole = (role: 'member' | null) =>
      app.inject({ method: 'PUT', url: `${path}/grafana`, headers, payload: { role } });
    expect((await setRole('member')).statusCode).toBe(409);
    expect((await setRole(null)).statusCode).toBe(200);
    const refreshed = await exchange({
      grant_type: 'refresh_token',
      refresh_token: issued.json().refresh_token,
    });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
    expect((await app.inject({ url: path, headers })).json()).toEqual({
      operator: true,
      tools: [],
    });
  });

  it('binds an employee to their assigned workspace and checks membership again on userinfo', async () => {
    await db.insert(organization).values({
      id: staffOrgId,
      name: 'Test staff',
      slug: `staff-${staffOrgId}`,
      createdAt: new Date(),
    });
    await db.insert(organization).values({
      id: otherOrgId,
      name: 'Customer',
      slug: `customer-${otherOrgId}`,
      createdAt: new Date(),
    });
    await withOrg(db, staffOrgId, async (tx) => {
      await tx.insert(projects).values([
        {
          id: sharedProjectId,
          orgId: staffOrgId,
          name: 'Shared product brief',
          description: launchBrief,
        },
        { id: privateProjectId, orgId: staffOrgId, name: 'Unshared draft' },
        { id: wideProjectId, orgId: staffOrgId, name: 'Wide table list' },
      ]);
      await tx.insert(attachments).values(
        wideTableIds.map((id, index) => ({
          id,
          orgId: staffOrgId,
          projectId: wideProjectId,
          filename:
            index === 0 ? '00-ineligible.bin' : `table-${String(index).padStart(2, '0')}.csv`,
          contentType: index === 0 ? 'application/octet-stream' : 'text/csv',
          size: 1,
        })),
      );
    });
    await withOrg(db, otherOrgId, async (tx) => {
      await tx
        .insert(projects)
        .values({ id: outsideProjectId, orgId: otherOrgId, name: 'Customer data' });
    });
    await db.insert(user).values({
      id: legacyUserId,
      email: `legacy-${legacyUserId}@example.com`,
      name: 'Legacy',
      emailVerified: true,
    });
    await db.insert(orgMember).values({
      id: randomUUID(),
      userId: legacyUserId,
      organizationId: staffOrgId,
      role: 'member',
      createdAt: new Date(),
    });
    const legacy = await app.inject({
      url: `/api/staff-agents/projects/${sharedProjectId}`,
      headers: { authorization: `Bearer ${legacyToken}` },
    });
    expect(legacy.statusCode).toBe(404);
    env.FLAGS_ON.push('mcp-server');
    const owner = await signUp(app);
    await db.insert(orgMember).values({
      id: randomUUID(),
      userId: owner.id,
      organizationId: staffOrgId,
      role: 'owner',
      createdAt: new Date(),
    });
    const selectOrg = (cookie: string, organizationId: string) =>
      app.inject({
        method: 'POST',
        url: '/api/auth/organization/set-active',
        headers: { cookie, origin },
        payload: { organizationId },
      });
    expect((await selectOrg(owner.cookie, staffOrgId)).statusCode).toBe(200);
    await db.insert(orgMember).values({
      id: randomUUID(),
      userId: owner.id,
      organizationId: otherOrgId,
      role: 'owner',
      createdAt: new Date(),
    });
    const workspaceAccess = (cookie: string) =>
      app.inject({ url: '/api/staff-agents/access', headers: { cookie, origin } });
    expect((await selectOrg(owner.cookie, otherOrgId)).statusCode).toBe(200);
    expect((await workspaceAccess(owner.cookie)).json()).toEqual([]);
    expect((await selectOrg(owner.cookie, staffOrgId)).statusCode).toBe(200);
    await ensureBucket();
    for (const [id, orgId, projectId] of [
      [sharedTableId, staffOrgId, sharedProjectId],
      [firstTableId, staffOrgId, sharedProjectId],
      [outsideTableId, otherOrgId, outsideProjectId],
      [binaryTableId, staffOrgId, sharedProjectId],
      [largeTableId, staffOrgId, sharedProjectId],
    ] as const) {
      const isTsv = id === firstTableId;
      const body =
        id === binaryTableId
          ? Uint8Array.of(0xff)
          : id === largeTableId
            ? 'x'.repeat(8193)
            : isTsv
              ? tableCsv.replaceAll(',', '\t')
              : tableCsv;
      const row = {
        id,
        orgId,
        projectId,
        filename: id === binaryTableId ? 'binary.csv' : isTsv ? 'review.tsv' : 'review.csv',
        contentType: isTsv ? 'application/octet-stream' : 'text/csv',
        size: typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength,
      };
      await withOrg(db, orgId, (tx) => tx.insert(attachments).values(row));
      const url = await presignUpload(`${orgId}/${projectId}/${id}`, row.contentType, row.size);
      expect(
        (
          await fetch(url, {
            method: 'PUT',
            headers: { 'content-type': row.contentType },
            body,
          })
        ).ok,
      ).toBe(true);
    }
    await withOrg(db, staffOrgId, (tx) =>
      tx.insert(attachments).values({
        id: inconsistentTableId,
        orgId: staffOrgId,
        projectId: outsideProjectId,
        filename: 'inconsistent.csv',
        size: 32,
        contentType: 'text/csv',
      }),
    );
    const draftList = `/api/projects/${sharedProjectId}/staff-drafts`;
    const publish = (id: string, cookie = owner.cookie) =>
      app.inject({
        method: 'POST',
        url: `${draftList}/${id}/publish`,
        headers: { cookie, origin },
      });
    const start = (cookie: string) =>
      authorize(cookie, { client_id: staffGate, redirect_uri: staffRedirect });
    for (const [index, label] of ['first', 'second'].entries()) {
      const id = staffIds[index]!;
      const membershipId = membershipIds[index]!;
      const email = `staff-${id}@example.com`;
      const staffName = `Staff ${label}`;
      await db
        .insert(user)
        .values({ id, email, name: staffName, role: 'user', emailVerified: true });
      await db.insert(orgMember).values({
        id: membershipId,
        userId: id,
        organizationId: staffOrgId,
        role: 'member',
        createdAt: new Date(),
      });
      const employee = await signUp(app, email);
      const granted = await authorize(employee.cookie, {
        client_id: staffGate,
        redirect_uri: staffRedirect,
        scope: 'openid email profile groups offline_access',
      });
      const result = await token(
        location(granted).searchParams.get('code')!,
        staffGate,
        staffRedirect,
      );
      expect(result.statusCode, result.body).toBe(200);
      const { id_token, access_token, refresh_token } = result.json();
      expect(refresh_token).toBeTruthy();
      expect(part(id_token, 1).groups).toEqual([`agent-workspace:${label}`]);
      const userinfo = () =>
        app.inject({
          url: '/api/auth/oauth2/userinfo',
          headers: { authorization: `Bearer ${access_token}` },
        });
      expect((await userinfo()).json().groups).toEqual([`agent-workspace:${label}`]);
      const check = (seat: string) =>
        app.inject({
          url: `/internal/staff-agents/${seat}/check`,
          headers: { authorization: `Bearer ${access_token}` },
        });
      expect((await check(label)).statusCode).toBe(204);
      expect((await check(label === 'first' ? 'second' : 'first')).statusCode).toBe(403);
      const tool = (id: string, access = projectTokens[index], method: 'GET' | 'PATCH' = 'GET') =>
        app.inject({
          method,
          url: `/api/staff-agents/projects/${id}`,
          headers: { authorization: `Bearer ${access}` },
        });
      const agent = await staffTools(projectTokens[index]!);
      expect((await agent.listTools()).tools.map(({ name }) => name)).toEqual([
        'find_company_sources',
        'get_company_project',
        'read_company_table',
        ...(index === 0 ? ['propose_company_project_update'] : []),
      ]);
      const project = (id: string) =>
        agent.callTool({ name: 'get_company_project', arguments: { id } });
      const readTable = (id: string, tableId: string) =>
        agent.callTool({ name: 'read_company_table', arguments: { id, tableId } });
      const findSources = async (query: string) =>
        StaffSourceSearch.parse(
          (await agent.callTool({ name: 'find_company_sources', arguments: { query } }))
            .structuredContent,
        );
      expect(await findSources('PRODUCT BRIEF')).toEqual({
        projects: [
          {
            id: sharedProjectId,
            name: 'Shared product brief',
            tables: [
              ...(index === 0 ? [{ id: binaryTableId, filename: 'binary.csv' }] : []),
              { id: sharedTableId, filename: 'review.csv' },
              ...(index === 0 ? [{ id: firstTableId, filename: 'review.tsv' }] : []),
            ],
            moreTables: false,
          },
        ],
        moreProjects: false,
      });
      expect((await findSources('unshared')).projects).toEqual(
        index === 0
          ? [{ id: privateProjectId, name: 'Unshared draft', tables: [], moreTables: false }]
          : [],
      );
      expect((await findSources('customer')).projects).toEqual([]);
      expect((await findSources('%')).projects).toEqual([]);
      if (index === 0) {
        const wide = await findSources('wide table');
        expect(wide.projects[0]?.moreTables).toBe(true);
        expect(wide.projects[0]?.tables.map(({ id }) => id)).toEqual(wideTableIds.slice(1, 11));
        const query = 'do-not-expose-search-value';
        const fault = vi
          .spyOn(db, 'transaction')
          .mockRejectedValueOnce(new Error(`Query failed for ${query} and ${wideProjectId}`));
        try {
          const failed = await agent.callTool({
            name: 'find_company_sources',
            arguments: { query },
          });
          expect(failed.isError).toBe(true);
          expect(JSON.stringify(failed)).toContain('Could not search company sources');
          expect(JSON.stringify(failed)).not.toContain(query);
          expect(JSON.stringify(failed)).not.toContain(wideProjectId);
          const diagnostics = sourceErrors.map((err) => err.stack ?? err.message).join('\n');
          expect(diagnostics).toContain('Could not search company sources');
          expect(diagnostics).not.toContain(query);
          expect(diagnostics).not.toContain(wideProjectId);
        } finally {
          fault.mockRestore();
        }
      }
      const downloadTable = (id: string, tableId: string, method: 'GET' | 'PATCH' = 'GET') =>
        app.inject({
          method,
          url: `/api/staff-agents/projects/${id}/tables/${tableId}`,
          headers: { authorization: `Bearer ${projectTokens[index]}` },
        });
      expect((await readTable(sharedProjectId, sharedTableId)).structuredContent).toEqual({
        id: sharedTableId,
        filename: 'review.csv',
        content: tableCsv,
      });
      const readByName = (id: string, filename: string) =>
        agent.callTool({ name: 'read_company_table', arguments: { id, filename } });
      expect((await readByName(sharedProjectId, 'review.csv')).structuredContent).toEqual({
        id: sharedTableId,
        filename: 'review.csv',
        content: tableCsv,
      });
      expect(Boolean((await readByName(sharedProjectId, 'review.tsv')).isError)).toBe(index !== 0);
      expect((await readByName(outsideProjectId, 'review.csv')).isError).toBe(true);
      expect((await readByName(sharedProjectId, 'missing.csv')).isError).toBe(true);
      const rename = (filename: string) =>
        withOrg(db, staffOrgId, (tx) =>
          tx.update(attachments).set({ filename }).where(eq(attachments.id, firstTableId)),
        );
      await rename('review.csv');
      try {
        const matched = await readByName(sharedProjectId, 'review.csv');
        if (index === 0) {
          expect(matched.isError).toBe(true);
          expect((await readTable(sharedProjectId, sharedTableId)).structuredContent).toMatchObject(
            {
              id: sharedTableId,
            },
          );
        } else {
          expect(matched.structuredContent).toMatchObject({ id: sharedTableId });
        }
      } finally {
        await rename('review.tsv');
      }
      expect(
        (
          await agent.callTool({
            name: 'read_company_table',
            arguments: { id: sharedProjectId, tableId: sharedTableId, filename: 'review.csv' },
          })
        ).isError,
      ).toBe(true);
      const tsv = await downloadTable(sharedProjectId, firstTableId);
      expect(tsv.statusCode).toBe(index === 0 ? 200 : 404);
      if (index === 0) expect(tsv.json().content).toBe(tableCsv.replaceAll(',', '\t'));
      expect((await downloadTable(sharedProjectId, binaryTableId)).statusCode).toBe(404);
      expect((await downloadTable(sharedProjectId, largeTableId)).statusCode).toBe(404);
      expect((await downloadTable(sharedProjectId, sharedTableId, 'PATCH')).statusCode).toBe(404);
      expect((await downloadTable(privateProjectId, sharedTableId)).statusCode).toBe(404);
      expect((await readTable(outsideProjectId, outsideTableId)).isError).toBe(true);
      const brief = StaffProject.parse((await project(sharedProjectId)).structuredContent);
      expect(brief).toMatchObject({
        id: sharedProjectId,
        name: 'Shared product brief',
        description: index === 0 ? launchBrief : publishedUpdate,
      });
      expect((await tool(privateProjectId)).statusCode).toBe(index === 0 ? 200 : 404);
      expect((await tool(outsideProjectId)).statusCode).toBe(404);
      expect((await project(outsideProjectId)).isError).toBe(true);
      expect((await tool(sharedProjectId, access_token)).statusCode).toBe(404);
      expect((await tool(sharedProjectId, projectTokens[index], 'PATCH')).statusCode).toBe(404);
      const assignment = async () =>
        (await staffWorkspaceAssignments()).find((seat) => seat.userId === id);
      expect(await assignment()).toMatchObject({ active: true });
      expect((await assignment())?.draftableProjects).toEqual(
        index === 0 ? [sharedProjectId, outsideProjectId] : undefined,
      );
      expect((await selectOrg(employee.cookie, staffOrgId)).statusCode).toBe(200);
      expect((await workspaceAccess(employee.cookie)).statusCode).toBe(403);
      const inventory = await workspaceAccess(owner.cookie);
      expect(inventory.statusCode, inventory.body).toBe(200);
      const workspace = inventory.json().find((seat: { name: string }) => seat.name === label);
      expect(workspace).toMatchObject({
        userName: staffName,
        active: true,
        readableTables: expect.arrayContaining([sharedTableId]),
        projectNames: { [sharedProjectId]: 'Shared product brief' },
        tableNames: { [sharedTableId]: 'review.csv' },
      });
      expect(workspace.projectNames[outsideProjectId]).toBeUndefined();
      expect(workspace.tableNames[outsideTableId]).toBeUndefined();
      expect(workspace.tableNames[inconsistentTableId]).toBeUndefined();
      expect(workspace.tableNames[largeTableId]).toBeUndefined();
      expect(workspace.tableNames[firstTableId]).toBe(index === 0 ? 'review.tsv' : undefined);
      expect(
        (await app.inject({ url: draftList, headers: { cookie: employee.cookie, origin } }))
          .statusCode,
      ).toBe(403);
      const propose = (project: string, description: string, revision = brief.revision) =>
        agent.callTool({
          name: 'propose_company_project_update',
          arguments: { id: project, description, revision },
        });
      let beforeRevocation: string | undefined;
      if (index === 0) {
        expect((await propose(privateProjectId, publishedUpdate)).isError).toBe(true);
        expect((await propose(outsideProjectId, publishedUpdate)).isError).toBe(true);
        const draftId = async (text: string, revision?: string) =>
          StaffDraftReceipt.parse(
            (await propose(sharedProjectId, text, revision)).structuredContent,
          ).id;
        const approved = await draftId(publishedUpdate);
        const stale = await draftId('Different result');
        expect(
          StaffProject.parse((await project(sharedProjectId)).structuredContent).description,
        ).toBe(launchBrief);
        expect((await publish(approved, employee.cookie)).statusCode).toBe(403);
        const [prior] = await withOrg(db, staffOrgId, (tx) =>
          tx
            .insert(staffProjectDrafts)
            .values({
              orgId: staffOrgId,
              projectId: sharedProjectId,
              authorId: owner.id,
              grantDigest: createHash('sha256').update(projectTokens[index]!).digest('hex'),
              description: 'Draft from the previous grant holder',
            })
            .returning({ id: staffProjectDrafts.id }),
        );
        const preview = await app.inject({
          url: draftList,
          headers: { cookie: owner.cookie, origin },
        });
        expect(preview.json()).toContainEqual(
          expect.objectContaining({
            id: approved,
            description: publishedUpdate,
            previousDescription: launchBrief,
          }),
        );
        expect(preview.json()).not.toContainEqual(expect.objectContaining({ id: prior!.id }));
        expect((await publish(prior!.id)).statusCode).toBe(409);
        const outcomes = await Promise.all([publish(approved), publish(approved)]);
        expect(outcomes.map(({ statusCode }) => statusCode).sort()).toEqual([200, 409]);
        expect(outcomes.find(({ statusCode }) => statusCode === 200)?.json().description).toBe(
          publishedUpdate,
        );
        expect((await publish(stale)).statusCode).toBe(409);
        expect((await propose(sharedProjectId, 'Uses the stale brief')).isError).toBe(true);
        expect(
          (await app.inject({ url: draftList, headers: { cookie: owner.cookie, origin } })).json(),
        ).toEqual([]);
        const current = StaffProject.parse((await project(sharedProjectId)).structuredContent);
        beforeRevocation = await draftId('After withdrawal', current.revision);
      } else {
        const denied = await app.inject({
          method: 'POST',
          url: `/api/staff-agents/projects/${sharedProjectId}/drafts`,
          headers: { authorization: `Bearer ${projectTokens[index]}` },
          payload: { description: 'No draft grant', revision: brief.revision },
        });
        expect(denied.statusCode).toBe(404);
      }
      await db.delete(orgMember).where(eq(orgMember.id, membershipId));
      if (beforeRevocation) expect((await publish(beforeRevocation)).statusCode).toBe(409);
      expect(await assignment()).toMatchObject({ active: false });
      const revoked = (await workspaceAccess(owner.cookie))
        .json()
        .find((seat: { name: string }) => seat.name === label);
      expect(revoked).toMatchObject({
        active: false,
        readableProjects: expect.arrayContaining([sharedProjectId]),
      });
      expect(revoked.userName).toBeUndefined();
      expect(revoked.projectNames).toBeUndefined();
      expect(revoked.tableNames).toBeUndefined();
      expect([401, 403]).toContain((await userinfo()).statusCode);
      expect((await check(label)).statusCode).toBe(403);
      expect((await tool(sharedProjectId)).statusCode).toBe(404);
      expect((await downloadTable(sharedProjectId, sharedTableId)).statusCode).toBe(404);
      await expect(project(sharedProjectId)).rejects.toThrow('invalid API key');
      await expect(readTable(sharedProjectId, sharedTableId)).rejects.toThrow('invalid API key');
      await expect(readByName(sharedProjectId, 'review.csv')).rejects.toThrow('invalid API key');
      await expect(findSources('product')).rejects.toThrow('invalid API key');
      await agent.close();
      const denied = await refresh(refresh_token, staffGate);
      expect(denied.statusCode, denied.body).toBe(403);
      expect(denied.json().access_token).toBeUndefined();
      await db.insert(orgMember).values({
        id: randomUUID(),
        userId: id,
        organizationId: staffOrgId,
        role: 'member',
        createdAt: new Date(),
      });
      expect((await check(label)).statusCode).toBe(403);
      expect((await tool(sharedProjectId)).statusCode).toBe(404);
      expect(await assignment()).toMatchObject({ active: false });
    }
    const reads = await withOrg(db, staffOrgId, (tx) =>
      tx
        .select({ actorId: auditLog.actorId })
        .from(auditLog)
        .where(eq(auditLog.target, sharedProjectId)),
    );
    expect([...new Set(reads.map(({ actorId }) => actorId))].sort()).toEqual([...staffIds].sort());
    const tableReads = await withOrg(db, staffOrgId, (tx) =>
      tx
        .select({ actorId: auditLog.actorId, action: auditLog.action })
        .from(auditLog)
        .where(eq(auditLog.target, sharedTableId)),
    );
    expect(tableReads).toHaveLength(6);
    for (const actorId of staffIds) {
      expect(tableReads.filter((row) => row.actorId === actorId)).toHaveLength(3);
    }
    expect(tableReads.every(({ action }) => action === 'staff_agent.table.read')).toBe(true);
    const outsider = await token(
      location(await start(member)).searchParams.get('code')!,
      staffGate,
      staffRedirect,
    );
    expect(outsider.statusCode, outsider.body).toBe(403);
    const opaque = await authorize(member, {
      client_id: staffGate,
      redirect_uri: staffRedirect,
      scope: 'profile',
    });
    const noOpenId = await token(
      location(opaque).searchParams.get('code')!,
      staffGate,
      staffRedirect,
    );
    expect(noOpenId.statusCode, noOpenId.body).toBe(403);
    expect(noOpenId.json().access_token).toBeUndefined();
  });

  it('sends a signed-out visitor to sign-in with the request, never to a foreign redirect', async () => {
    const out = location(await authorize(''));
    expect(out.pathname).toBe('/sign-in');
    expect(out.searchParams.get('client_id')).toBe('grafana');

    const foreign = await authorize(operator, { redirect_uri: 'https://evil.example.com/cb' });
    expect(String(foreign.headers.location ?? '')).not.toContain('evil.example.com');
  });

  it('allows offline_access, as Vaultwarden requests it, and returns a refresh token', async () => {
    const res = await authorize(operator, { scope: 'openid email profile offline_access' });
    const code = location(res).searchParams.get('code');
    expect(code, String(res.headers.location)).toBeTruthy();
    const t = await token(code!);
    expect(t.statusCode, t.body).toBe(200);
    const { refresh_token } = t.json();
    expect(refresh_token).toBeTruthy();
    const refreshed = await exchange({ grant_type: 'refresh_token', refresh_token });
    expect(refreshed.statusCode, refreshed.body).toBe(200);
  });

  it('rejects a legacy refresh token that the old API issued during upgrade', async () => {
    const raw = randomUUID();
    await db.insert(oauthRefreshToken).values({
      id: randomUUID(),
      token: createHash('sha256').update(raw).digest('base64url'),
      clientId: 'grafana',
      userId: operatorId,
      scopes: ['openid', 'email', 'offline_access'],
      expiresAt: new Date(Date.now() + 60_000),
    });
    const res = await exchange({ grant_type: 'refresh_token', refresh_token: raw });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error).toBe('invalid_grant');
  });

  it('refuses a wrong client secret', async () => {
    const code = location(await authorize(operator)).searchParams.get('code')!;
    const t = await app.inject({
      method: 'POST',
      url: '/api/auth/oauth2/token',
      headers: {
        authorization: `Basic ${Buffer.from('grafana:wrong').toString('base64')}`,
        'content-type': 'application/x-www-form-urlencoded',
      },
      payload: `grant_type=authorization_code&code=${code}&redirect_uri=${encodeURIComponent(redirectUri)}`,
    });
    expect(t.statusCode).toBe(401);
  });

  it('keeps client management closed: clients come only from the environment', async () => {
    for (const url of ['/api/auth/oauth2/create-client', '/api/auth/oauth2/register']) {
      const res = await app.inject({
        method: 'POST',
        url,
        headers: { origin, cookie: operator },
        payload: { redirect_uris: ['https://evil.example.com/cb'] },
      });
      expect(res.statusCode, url).toBe(404);
    }
  });
});
