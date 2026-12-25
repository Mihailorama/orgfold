// Staff single sign-on into the tools (docs/sso.md, ORGFOLD-97).
import { createHash } from 'node:crypto';
import { oauthClient, session, staffToolGrants } from '@app/db';
import { APIError } from 'better-auth/api';
import { and, eq, inArray } from 'drizzle-orm';
import { db } from './db.ts';
import { env } from './env.ts';
import { isEnabled } from './flags.ts';
import { isListedOperator } from './operator-guard.ts';
import { STAFF_AGENT_CLIENT } from './staff-sso.ts';

/** Client ids, also the env prefix: `temporal-ui` -> SSO_TEMPORAL_UI_SECRET. */
export const SSO_TOOLS = [
  'grafana',
  'temporal-ui',
  'langfuse',
  'vaultwarden',
  'glitchtip',
  'postiz',
  'oauth2-proxy',
  STAFF_AGENT_CLIENT,
] as const;

export const STAFF_TOOL_ROLES = ['member', 'admin'] as const;
type StaffToolRole = (typeof STAFF_TOOL_ROLES)[number];

// Dedicated clients with a supported team access policy. Shared gates stay operator-only.
const teamTools = {
  grafana: { name: 'Grafana', roles: STAFF_TOOL_ROLES },
  vaultwarden: { name: 'Vaultwarden', roles: ['member'] as readonly StaffToolRole[] },
} satisfies Partial<
  Record<
    (typeof SSO_TOOLS)[number],
    {
      name: string;
      roles: readonly StaffToolRole[];
    }
  >
>;

export const OPERATORS_GROUP = 'operators';

const envKey = (id: string, suffix: string) =>
  `SSO_${id.toUpperCase().replaceAll('-', '_')}_${suffix}`;

/** The configured clients, from the environment (read once). */
export const ssoClients = SSO_TOOLS.flatMap((id) => {
  const secret = process.env[envKey(id, 'SECRET')];
  const uris = (process.env[envKey(id, 'REDIRECT_URIS')] ?? '')
    .split(',')
    .map((u) => u.trim())
    .filter(Boolean);
  if (!secret || !uris.length) return [];
  if (env.NODE_ENV === 'production' && (secret.length < 32 || secret.startsWith('local-dev'))) {
    throw new Error(`${envKey(id, 'SECRET')}: use a random value of 32+ characters`);
  }
  return [{ id, secret, redirectUris: uris }];
});
export const ssoClientIds = new Set<string>(ssoClients.map((c) => c.id));

export const staffTools = Object.entries(teamTools).map(([id, tool]) => ({
  id,
  ...tool,
  connected: ssoClientIds.has(id),
}));

export async function requireStaffMfa(userId: string, sessionId?: string | null) {
  const [proof] = sessionId
    ? await db
        .select({ verified: session.mfaVerified, impersonatedBy: session.impersonatedBy })
        .from(session)
        .where(and(eq(session.id, sessionId), eq(session.userId, userId)))
    : [];
  if (!proof?.verified || proof.impersonatedBy) {
    throw new APIError('FORBIDDEN', { message: 'sign in again with two-factor authentication' });
  }
}

/** Better Auth's stored form of a client secret (its default: SHA-256, base64url). */
const hashSecret = (s: string) => createHash('sha256').update(s).digest('base64url');

// Older refresh tokens were issued without session-level MFA and must no longer resolve.
export const hashSsoToken = (token: string, type: string) =>
  hashSecret(type === 'refresh_token' ? `staff-mfa-v1:${token}` : token);

/**
 * Upserts the configured clients and disables the ones no longer configured, so removing the
 * env vars revokes a tool. Trusted first-party clients: no consent screen, PKCE optional (some
 * tools, e.g. Grafana's defaults, do not send it), secret at the token endpoint.
 */
export async function syncSsoClients() {
  const now = new Date();
  for (const c of ssoClients) {
    const row = {
      clientId: c.id,
      clientSecret: hashSecret(c.secret),
      name: c.id,
      redirectUris: c.redirectUris,
      scopes: ['openid', 'profile', 'email', 'groups', 'offline_access'], // refresh tokens (Vaultwarden asks)
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      tokenEndpointAuthMethod: 'client_secret_basic',
      skipConsent: true,
      requirePKCE: false,
      disabled: false,
      metadata:
        c.id === STAFF_AGENT_CLIENT ? { staffAgentSso: true } : { staffSso: true, toolId: c.id },
      updatedAt: now,
    };
    await db
      .insert(oauthClient)
      .values({ id: c.id, createdAt: now, ...row })
      .onConflictDoUpdate({ target: oauthClient.clientId, set: row });
  }
  const removed = SSO_TOOLS.filter((t) => !ssoClientIds.has(t));
  if (removed.length) {
    await db
      .update(oauthClient)
      .set({ disabled: true, updatedAt: now })
      .where(inArray(oauthClient.clientId, removed));
  }
  return { clients: ssoClients.length };
}

export function staffToolId(metadata?: Record<string, unknown> | null) {
  if (!metadata?.staffSso) return;
  if (typeof metadata.toolId !== 'string' || !ssoClientIds.has(metadata.toolId)) {
    throw new APIError('FORBIDDEN', { message: 'tool single sign-on is unavailable' });
  }
  return metadata.toolId;
}

export async function ssoClaims(
  u: { id: string; email: string; emailVerified: boolean; twoFactorEnabled?: boolean | null },
  toolId?: string,
) {
  if (!toolId) return {};
  if (!u.emailVerified || !u.twoFactorEnabled) {
    throw new APIError('FORBIDDEN', {
      message: 'verify your email and turn on two-factor authentication',
    });
  }
  if (isListedOperator(u)) return { groups: [OPERATORS_GROUP], tool_role: 'admin' };

  const tool = staffTools.find((t) => t.id === toolId);
  if (tool && (await isEnabled('staff-tool-access', { userId: u.id }))) {
    const [grant] = await db
      .select({ role: staffToolGrants.role })
      .from(staffToolGrants)
      .where(and(eq(staffToolGrants.userId, u.id), eq(staffToolGrants.toolId, toolId)));
    if (grant && tool.roles.includes(grant.role)) {
      return { groups: ['staff'], tool_role: grant.role };
    }
  }
  throw new APIError('FORBIDDEN', { message: 'you do not have access to this tool' });
}
