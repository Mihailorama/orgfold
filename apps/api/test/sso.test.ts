// Staff single sign-on (docs/sso.md): the app as the tools' OpenID Connect provider. The whole
// authorization code flow as a tool runs it, per-tool tokens, closed client management.
import { createHash, createPublicKey, randomUUID, verify } from 'node:crypto';
import type { LightMyRequestResponse } from 'fastify';
import * as OTPAuth from 'otpauth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Env is read once at import: the operator list and one tool client, before the app loads.
const opEmail = `sso-op-${randomUUID()}@example.com`;
process.env.OPERATOR_EMAILS = opEmail;
const secret = 'local-dev-grafana-sso-secret';
const redirectUri = 'http://localhost:3001/login/generic_oauth';
process.env.SSO_GRAFANA_SECRET = secret;
process.env.SSO_GRAFANA_REDIRECT_URIS = redirectUri;
const gateRedirect = 'http://localhost:4180/oauth2/callback';
process.env.SSO_OAUTH2_PROXY_SECRET = secret;
process.env.SSO_OAUTH2_PROXY_REDIRECT_URIS = gateRedirect;
const { buildApp } = await import('../src/app.ts');
const { db, pool } = await import('../src/db.ts');
const { auditLog, oauthRefreshToken, staffToolGrants, user, withOperatorRead } = await import(
  '@app/db'
);
const { eq, like } = await import('drizzle-orm');
const { allowedOrigins, env } = await import('../src/env.ts');
const { closeTemporal } = await import('../src/temporal.ts');
const { syncOperators } = await import('../src/operator-guard.ts');
const { syncSsoClients } = await import('../src/sso.ts');
const { cookieOf, signUp } = await import('./sign-in.ts');

const app = await buildApp();
const origin = allowedOrigins[0]!;
const basic = `Basic ${Buffer.from(`grafana:${secret}`).toString('base64')}`;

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

const exchange = (payload: Record<string, string>, client = 'grafana') =>
  app.inject({
    method: 'POST',
    url: '/api/auth/oauth2/token',
    headers: {
      authorization:
        client === 'grafana'
          ? basic
          : `Basic ${Buffer.from(`${client}:${secret}`).toString('base64')}`,
      'content-type': 'application/x-www-form-urlencoded',
    },
    payload: new URLSearchParams(payload).toString(),
  });
const token = (code: string, client = 'grafana', redirect = redirectUri) =>
  exchange({ grant_type: 'authorization_code', code, redirect_uri: redirect }, client);

const part = (jwt: string, i: number) =>
  JSON.parse(Buffer.from(jwt.split('.')[i]!, 'base64url').toString());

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
  await syncOperators();
  operatorId = op.id;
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

  it('refuses an operator without two-factor', async () => {
    await setTwoFactor(false);
    const t = await token(location(await authorize(operator)).searchParams.get('code')!);
    expect(t.statusCode, t.body).toBe(403);
    await setTwoFactor(true);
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

  it('lets an operator remove a listed operator’s previous explicit grant', async () => {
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
    expect((await app.inject({ url: path, headers })).json()).toEqual({
      operator: true,
      tools: [],
    });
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
