import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { schema } from '@app/db';
import { oauthProvider } from '@better-auth/oauth-provider';
import { passkey } from '@better-auth/passkey';
import * as Sentry from '@sentry/node-core';
import { betterAuth } from 'better-auth';
import { drizzleAdapter } from 'better-auth/adapters/drizzle';
import { APIError, createAuthMiddleware, getSessionFromCtx } from 'better-auth/api';
import { admin, emailOTP, genericOAuth, jwt, organization, twoFactor } from 'better-auth/plugins';
import { and, eq, gt } from 'drizzle-orm';
import { z } from 'zod';
import { apiKeys, operatorAccess, orgAccess } from './access.ts';
import { entitlements } from './billing/entitlements.ts';
import { attachReferral, cleanReferral } from './billing/referrals.ts';
import { triggerRewards } from './billing/rewards.ts';
import { db } from './db.ts';
import { type EmailKind, pickLocale, renderEmail } from './email.ts';
import { allowedOrigins, env } from './env.ts';
import { ACCEPTANCE_REQUIRED, hasAccepted, LEGAL } from './legal.ts';
import { mfaGuard } from './mfa.ts';
import { operatorGuard } from './operator-guard.ts';
import { assertAllowedEmail } from './signup-guard.ts';
import { hashSsoToken, requireStaffMfa, ssoClaims, ssoClientIds, staffToolId } from './sso.ts';
import { STAFF_AGENT_CLIENT, staffAgentClaims } from './staff-sso.ts';
import { type CrmEvent, startCrmSync, startSendEmail } from './temporal.ts';

/** Renders in the request's language and starts the worker's SendEmailWorkflow; that is all. */
async function sendEmail(
  kind: EmailKind,
  to: string,
  url: string,
  key: string,
  request: Request | undefined,
  vars: { name?: string; org?: string; inviter?: string } = {},
) {
  try {
    const locale = pickLocale(request?.headers.get('accept-language'));
    await startSendEmail({ kind, to, ...(await renderEmail(kind, locale, url, vars)) }, key);
  } catch (err) {
    Sentry.captureException(err); // the message carries no address, token or link
    throw err;
  }
}

/** Person / company in the CRM (docs/crm.md). A Temporal outage never blocks a sign-up. */
const crmSync = async (e: CrmEvent) => {
  await startCrmSync(e).catch((err) => Sentry.captureException(err));
};
const personSync = (userId: string) =>
  crmSync({ kind: 'user.created', eventId: `user:${userId}`, userId });

// Optional SSO: set OIDC_ISSUER/OIDC_CLIENT_ID/OIDC_CLIENT_SECRET to enable "Sign in with SSO".
// Callback (register it at the IdP): ${BETTER_AUTH_URL}/api/auth/callback/oidc. PKCE is on.
const oidc =
  env.OIDC_ISSUER && env.OIDC_CLIENT_ID && env.OIDC_CLIENT_SECRET
    ? [
        genericOAuth({
          config: [
            {
              providerId: 'oidc',
              clientId: env.OIDC_CLIENT_ID,
              clientSecret: env.OIDC_CLIENT_SECRET,
              // Issuers often end with '/' (Authentik, Keycloak realms do not): avoid '//.well-known'.
              discoveryUrl: `${env.OIDC_ISSUER.replace(/\/+$/, '')}/.well-known/openid-configuration`,
              scopes: ['openid', 'email', 'profile'],
            },
          ],
        }),
      ]
    : [];
export const ssoEnabled = oidc.length > 0;

/** Organization endpoints a user may call before accepting the terms (see legal-guard below). */
const LEGAL_OPEN = new Set([
  '/organization/leave',
  '/organization/reject-invitation',
  '/organization/set-active',
  '/organization/check-slug',
]);

/**
 * The only keys an organization's `metadata` may hold (onboarding company details,
 * docs/onboarding.md). Checked on create and update; anything else is a 400.
 */
export const ORG_SIZES = ['1-10', '11-50', '51-200', '201-1000', '1000+'] as const;
export const OrgMetadata = z.strictObject({
  size: z.enum(ORG_SIZES).optional(),
  website: z
    .url({ protocol: /^https?$/ })
    .max(200)
    .optional(),
});
const checkMetadata = async ({ organization }: { organization: { metadata?: unknown } }) => {
  if (organization.metadata != null && !OrgMetadata.safeParse(organization.metadata).success) {
    throw new APIError('BAD_REQUEST', { message: 'invalid organization metadata' });
  }
};

// 2FA and passkeys (ADR 0017). TOTP + backup codes + trusted devices; passwordless: no account
// has a password, so enrolment and changes ask for a recent sign-in instead (mfa.ts).
const totp = twoFactor({ issuer: env.APP_NAME, allowPasswordless: true });
export const mailDeferred = (env.STACK_MODES ?? '').split(',').includes('smtp:skip');
const setupId = (email: string) => `orgfold-owner-setup:${email}`;
const hashSetup = (token: string) => createHash('sha256').update(token).digest('hex');
const createNativeSigninOtp = (email: string): Promise<string> =>
  auth.api.createVerificationOTP({ body: { email, type: 'sign-in' } });

// ORGFOLD-130: setup tokens use their own record so email resend never consumes or mails them.
export async function issueSetupOtp(email: string) {
  const id = setupId(email);
  const token = randomBytes(32).toString('hex');
  const value = hashSetup(token);
  const expiresAt = new Date(Date.now() + 5 * 60 * 1000);
  await db
    .insert(schema.verification)
    .values({ id, identifier: id, value, expiresAt })
    .onConflictDoUpdate({ target: schema.verification.id, set: { value, expiresAt } });
  return token;
}

export const auth = betterAuth({
  baseURL: env.BETTER_AUTH_URL,
  basePath: '/api/auth',
  secret: env.BETTER_AUTH_SECRET,
  trustedOrigins: allowedOrigins,
  database: drizzleAdapter(db, { provider: 'pg', schema }),
  // Lifetime from config/legal.json: the cookie policy states the same duration (docs/legal.md).
  session: {
    expiresIn: LEGAL.sessionDays * 24 * 60 * 60,
    additionalFields: { mfaVerified: { type: 'boolean', defaultValue: false, input: false } },
  },
  // The CRM person is synced once the email is verified (here, or below for SSO users the IdP
  // vouches for): an unverified sign-up must not claim a CRM person who has that email.
  // Referral the sign-up came with (docs/growth.md); only a well-formed code is stored.
  // Legal acceptance and marketing consent (docs/legal.md): read-only here (input: false), set
  // only through /api/legal and /api/unsubscribe; on the session so requireRole can check them.
  user: {
    additionalFields: {
      referralCode: { type: 'string', required: false, input: true },
      termsVersion: { type: 'string', required: false, input: false },
      privacyVersion: { type: 'string', required: false, input: false },
      legalAcceptedAt: { type: 'date', required: false, input: false },
      ageConfirmedAt: { type: 'date', required: false, input: false },
      marketingOptIn: { type: 'boolean', required: false, input: false, defaultValue: false },
      marketingOptInAt: { type: 'date', required: false, input: false },
      locale: { type: 'string', required: false, input: false },
    },
  },
  // Disposable addresses (signup-guard.ts) are refused on every user write: email sign-up, SSO,
  // operator-created users and an email change. Invitations are checked in organizationHooks.
  databaseHooks: {
    session: {
      create: {
        before: async (data, ctx) => {
          const path = ctx?.path;
          const verified =
            path === '/two-factor/verify-totp' || path === '/two-factor/verify-backup-code';
          return { data: { ...data, mfaVerified: verified } };
        },
      },
    },
    user: {
      create: {
        // A code sign-up sends no name; mails and invitations greet by it, so start with the
        // address's local part (the user can change it).
        before: async (user) => {
          await assertAllowedEmail(user.email);
          return {
            data: {
              ...user,
              name: user.name || user.email.split('@')[0],
              referralCode: cleanReferral(user.referralCode),
            },
          };
        },
        after: async (user) => {
          if (user.emailVerified) await personSync(user.id);
        },
      },
      update: {
        // The referral is set at sign-up only: update-user cannot change it (docs/growth.md).
        before: async (user) => {
          assertAllowedEmail(user.email);
          return { data: { ...user, referralCode: undefined } };
        },
      },
    },
  },
  // Passwordless (ADR 0033): one-time e-mail codes, passkeys and SSO. No passwords anywhere.
  emailAndPassword: { enabled: false },
  // Code sign-in verifies the address itself; this covers OIDC users the IdP does not vouch for.
  emailVerification: { afterEmailVerification: (user) => personSync(user.id) },
  plugins: [
    // Sign-in (and sign-up on first use) by a 6-digit code mailed to the address. Codes are stored
    // encrypted, expire after 5 minutes and allow 3 tries; the resend cooldown is in app.ts.
    emailOTP({
      otpLength: 6,
      expiresIn: 5 * 60,
      allowedAttempts: 3,
      storeOTP: 'encrypted',
      // Asking again resends the same code (new expiry) until its tries run out: nobody can
      // replace someone else's pending code, and guesses count against one code.
      resendStrategy: 'reuse',
      overrideDefaultEmailVerification: true,
      // Only these two kinds: the password-reset and change-email codes are never mailed, so
      // their endpoints have nothing to accept.
      sendVerificationOTP: async ({ email, otp, type }, ctx) => {
        const kind = { 'sign-in': 'sign-in-code', 'email-verification': 'verify-email' } as const;
        if (type !== 'sign-in' && type !== 'email-verification') return;
        await sendEmail(kind[type], email, otp, randomUUID(), ctx?.request);
      },
    }),
    organization({
      // Seats come from the plan (config/plans.json); checked on add-member and invite accept.
      membershipLimit: async (_user, org) => (await entitlements(org.id)).limits.seats,
      ...orgAccess,
      organizationHooks: {
        beforeCreateOrganization: checkMetadata,
        beforeUpdateOrganization: checkMetadata,
        beforeCreateInvitation: async ({ invitation }) => assertAllowedEmail(invitation.email),
        afterCreateOrganization: async ({ organization, user }) => {
          await attachReferral(organization.id, user.id);
          await crmSync({
            kind: 'org.created',
            eventId: `org:${organization.id}`,
            orgId: organization.id,
            userId: user.id,
          });
        },
        // Rewards (docs/growth.md): both run after Better Auth committed the change. The worker
        // re-checks the conditions (verified, still a member after holdDays; profile complete).
        afterAcceptInvitation: async ({ member, user, organization }) => {
          await triggerRewards('invitation.accepted', {
            orgId: organization.id,
            subject: member.userId,
            userId: user.id,
          });
        },
        afterUpdateOrganization: async ({ organization, user }) => {
          if (!organization) return;
          await triggerRewards('org.profile_completed', {
            orgId: organization.id,
            subject: organization.id,
            userId: user.id,
            metadata: organization.metadata,
          });
        },
      },
      // Better Auth gives no link for invitations: the web's accept page (apps/web).
      sendInvitationEmail: (data, request) =>
        sendEmail(
          'invitation',
          data.email,
          `${env.BETTER_AUTH_URL}/accept-invitation/${data.id}`,
          `${data.id}:${new Date(data.invitation.expiresAt).toISOString()}`, // a re-send renews it
          request,
          { org: data.organization.name, inviter: data.inviter.user.name },
        ),
    }),
    apiKeys,
    totp,
    {
      id: 'email-otp-guards',
      hooks: {
        // No code (and no mail) for a disposable address: refused before one is created.
        before: [
          {
            matcher: (c) => c.path === '/email-otp/send-verification-otp',
            handler: createAuthMiddleware(async (ctx) => {
              if (mailDeferred)
                throw new APIError('BAD_REQUEST', {
                  message: 'Email is not set up. Use the setup link from your installer.',
                });
              await assertAllowedEmail((ctx.body as { email?: string } | undefined)?.email);
            }),
          },
          {
            matcher: (c) => c.path === '/sign-in/email-otp',
            handler: createAuthMiddleware(async (ctx) => {
              const token = typeof ctx.body?.otp === 'string' ? ctx.body.otp : '';
              const isSetup = /^[a-f0-9]{64}$/.test(token);
              if (!mailDeferred && !isSetup) return;
              const email = typeof ctx.body?.email === 'string' ? ctx.body.email.toLowerCase() : '';
              if (mailDeferred && isSetup && email && email === env.OPERATOR_EMAILS[0]) {
                const [owner] = await db
                  .select({ id: schema.user.id })
                  .from(schema.user)
                  .where(eq(schema.user.email, email))
                  .limit(1);
                if (!owner) {
                  const [used] = await db
                    .delete(schema.verification)
                    .where(
                      and(
                        eq(schema.verification.id, setupId(email)),
                        eq(schema.verification.value, hashSetup(token)),
                        gt(schema.verification.expiresAt, new Date()),
                      ),
                    )
                    .returning({ id: schema.verification.id });
                  if (used) {
                    // Complete the native OTP sign-in. Its cookie, account hooks and 2FA still apply.
                    const otp = await createNativeSigninOtp(email);
                    return { context: { body: { ...ctx.body, otp } } };
                  }
                }
              }
              throw new APIError('BAD_REQUEST', { message: 'This setup link is no longer valid.' });
            }),
          },
        ],
        // The twoFactor plugin only challenges password sign-ins; run its same step after a code
        // sign-in, so an account with TOTP gets { twoFactorRedirect } and no session.
        after: [
          {
            matcher: (c) => c.path === '/sign-in/email-otp',
            handler: totp.hooks.after[0]!.handler,
          },
        ],
      },
    },
    // Legal acceptance (docs/legal.md): every path that creates a user (email code, SSO, an
    // invitation's sign-up) ends in the web's acceptance step; until then organization changes
    // are refused here and tenant routes in requireRole. Leaving, declining an invitation and
    // switching the active organization stay open (data-subject rights need them).
    {
      id: 'legal-guard',
      hooks: {
        before: [
          {
            matcher: (c) =>
              c.request?.method === 'POST' &&
              (c.path ?? '').startsWith('/organization/') &&
              !LEGAL_OPEN.has(c.path ?? ''),
            handler: createAuthMiddleware(async (ctx) => {
              const session = await getSessionFromCtx(ctx);
              if (!session || session.session.impersonatedBy) return;
              if (!hasAccepted(session.user as Parameters<typeof hasAccepted>[0])) {
                throw new APIError('FORBIDDEN', {
                  message: ACCEPTANCE_REQUIRED,
                  code: 'LEGAL_ACCEPTANCE_REQUIRED',
                });
              }
            }),
          },
        ],
      },
    },
    // A passkey sign-in is multi-factor on its own (device + PIN/biometric): no TOTP step.
    passkey({
      rpID: env.PASSKEY_RP_ID ?? new URL(env.BETTER_AUTH_URL).hostname,
      rpName: env.APP_NAME,
      origin: env.PASSKEY_ORIGIN.length ? env.PASSKEY_ORIGIN : new URL(env.BETTER_AUTH_URL).origin,
    }),
    mfaGuard(),
    // Operator console (docs/admin.md): role `operator` from OPERATOR_EMAILS, "view as user"
    // sessions (read-only via operatorGuard, time-boxed, never of another operator). Its HTTP
    // endpoints are closed (app.ts); /api/admin calls it server-side with a reason and audit.
    admin({
      ...operatorAccess,
      defaultRole: 'user',
      adminRoles: ['operator'],
      impersonationSessionDuration: env.OPERATOR_IMPERSONATION_MINUTES * 60,
      allowImpersonatingAdmins: false,
    }),
    operatorGuard(),
    ...oidc,
    // Staff single sign-on into the tools (docs/sso.md): the app is their OpenID Connect provider.
    // RS256: every tool's OIDC library verifies it (the jwt plugin's default EdDSA is not).
    jwt({ jwks: { keyPairConfig: { alg: 'RS256' } } }),
    oauthProvider({
      loginPage: '/sign-in',
      consentPage: '/sign-in', // never shown: tool clients skip consent and none other exists
      scopes: ['openid', 'profile', 'email', 'offline_access', 'groups'],
      allowDynamicClientRegistration: false,
      cachedTrustedClients: ssoClientIds,
      storeTokens: { hash: hashSsoToken },
      // This runs before token creation, including refresh and requests without openid.
      customTokenResponseFields: async ({ user, metadata, grantType, verificationValue }) => {
        if (metadata?.staffAgentSso) {
          await staffAgentClaims(user);
          return {};
        }
        const toolId = staffToolId(metadata);
        if (!toolId) return {};
        if (!user) throw new APIError('FORBIDDEN', { message: 'staff sign-in required' });
        if (grantType === 'authorization_code') {
          await requireStaffMfa(user.id, verificationValue?.sessionId);
        }
        await ssoClaims(user, toolId);
        return {};
      },
      customIdTokenClaims: ({ user, metadata }) =>
        metadata?.staffAgentSso ? staffAgentClaims(user) : ssoClaims(user, staffToolId(metadata)),
      customUserInfoClaims: ({ user, jwt }) => {
        const toolId = String(jwt.azp ?? jwt.client_id);
        if (toolId === STAFF_AGENT_CLIENT) return staffAgentClaims(user);
        return ssoClaims(user, ssoClientIds.has(toolId) ? toolId : undefined);
      },
    }),
  ],
  // Rate limiting is done by @fastify/rate-limit backed by Redis (shared across replicas).
  rateLimit: { enabled: false },
  advanced: {
    // Mail callbacks run after the response: a code request answers equally fast whether or
    // not the account exists (no enumeration by timing).
    backgroundTasks: { handler: (task) => void task.catch((err) => Sentry.captureException(err)) },
    useSecureCookies: env.NODE_ENV === 'production',
    defaultCookieAttributes: { httpOnly: true, sameSite: 'lax' },
  },
  telemetry: { enabled: false },
});
