import { z } from 'zod';

const list = z
  .string()
  .default('')
  .transform((s) =>
    s
      .split(',')
      .map((x) => x.trim())
      .filter(Boolean),
  );

const deskUrl = z.union([z.url({ protocol: /^https?$/ }), z.literal('')]).optional();

const schema = z
  .object({
    NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
    PORT: z.coerce.number().int().positive().default(3000),
    LOG_LEVEL: z
      .enum(['fatal', 'error', 'warn', 'info', 'debug', 'trace', 'silent'])
      .default('info'),
    DATABASE_URL: z.url(),
    /** Redis store for rate limiting. */
    REDIS_URL: z.string().default('redis://localhost:6379'),
    TEMPORAL_ADDRESS: z.string().default('localhost:7233'),
    TEMPORAL_NAMESPACE: z.string().default('default'),
    TEMPORAL_TASK_QUEUE: z.string().default('projects'),
    /** Task queue of the worker's SendEmailWorkflow (docs/email.md). */
    EMAIL_TASK_QUEUE: z.string().default('email'),
    /** Refuse disposable addresses at sign-up, email change and invitation (docs/security.md). */
    SIGNUP_BLOCK_DISPOSABLE: z.stringbool().default(true),
    /** Domains (and their subdomains) always accepted / always refused, comma-separated. */
    SIGNUP_EMAIL_ALLOW_DOMAINS: list.transform((l) => l.map((d) => d.toLowerCase())),
    SIGNUP_EMAIL_DENY_DOMAINS: list.transform((l) => l.map((d) => d.toLowerCase())),
    S3_ENDPOINT: z.url().optional(),
    /** Endpoint browsers use for presigned URLs; defaults to S3_ENDPOINT. */
    S3_PUBLIC_ENDPOINT: z.url().optional(),
    S3_PUBLIC_ORIGIN: z.string().optional(),
    S3_REGION: z.string().default('us-east-1'),
    S3_BUCKET: z.string().default('attachments'),
    /** Bucket the worker stores LLM request/response content in (worker AI_CONTENT_BUCKET). */
    AI_CONTENT_BUCKET: z.string().default('ai-calls'),
    S3_ACCESS_KEY_ID: z.string().min(1),
    S3_SECRET_ACCESS_KEY: z.string().min(1),
    /** Behind reverse proxies req.ip comes from X-Forwarded-For: the number of proxy hops in
     * front of the API (production: 2, Caddy then the web container's nginx), or `true` to trust
     * every hop. Off by default: clients could make up their IP. */
    TRUST_PROXY: z
      .string()
      .default('false')
      .transform((v) => (/^\d+$/.test(v) ? Number(v) : v === 'true')),
    BETTER_AUTH_SECRET: z.string().min(32),
    /** The previous BETTER_AUTH_SECRET while rotating it: unsubscribe links signed with it still
     * work (docs/legal.md). Remove it once old marketing mails no longer matter. */
    BETTER_AUTH_PREVIOUS_SECRET: z.string().min(32).optional(),
    /** Public origin users reach the app on (web origin; /api is proxied there). */
    BETTER_AUTH_URL: z.url(),
    /** Extra browser origins allowed to call the API with credentials. */
    CORS_ORIGINS: list,
    OTEL_EXPORTER_OTLP_ENDPOINT: z.union([z.url(), z.literal('')]).optional(),
    /** Error tracking (Sentry protocol: Sentry or GlitchTip); empty = off. Read in sentry.ts. */
    SENTRY_DSN: z.union([z.url(), z.literal('')]).optional(),
    /** Public API: requests per minute per API key (Redis, shared across replicas). */
    API_KEY_RATE_LIMIT_PER_MINUTE: z.coerce.number().int().positive().default(600),
    /**
     * Keys that encrypt webhook signing secrets at rest: `id:secret,id:secret` (secret >= 32
     * chars, e.g. `openssl rand -base64 32`). The first one encrypts; the worker decrypts with
     * any of them and re-encrypts old rows with the first (docs/public-api.md, key rotation).
     */
    WEBHOOK_ENCRYPTION_KEYS: z
      .string()
      .min(1)
      .transform((s) => s.split(',').map((k) => k.trim()))
      .pipe(
        z
          .array(z.string().regex(/^[A-Za-z0-9_-]{1,32}:.{32,}$/, 'expected id:secret (32+ chars)'))
          .min(1),
      ),
    /** Outbound webhooks: largest JSON body publishEvent() accepts (the worker checks it too). */
    WEBHOOK_MAX_PAYLOAD_BYTES: z.coerce.number().int().positive().default(65_536),
    /** Data-subject rights (docs/privacy.md): days a requested deletion waits, cancellable. */
    PRIVACY_DELETION_GRACE_DAYS: z.coerce.number().min(0).default(14),
    /** At most one data export per user or organization in this many hours. */
    PRIVACY_EXPORT_INTERVAL_HOURS: z.coerce.number().min(0).default(24),
    /** Shown in authenticator apps (TOTP issuer) and passkey prompts (WebAuthn RP name). */
    APP_NAME: z.string().min(1).default('Workspace'),
    APP_LOGO_URL: z.string().optional(),
    /** Sender of transactional mail (the worker sends it); shown in the company profile. */
    MAIL_FROM: z.string().min(1).optional(),
    /** How each component runs, written by `pnpm run infra` (stack page, docs/admin.md). */
    STACK_MODES: z.string().optional(),
    STACK_CONFIG_REVISION: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    /** WebAuthn relying party: registrable domain, defaults to the BETTER_AUTH_URL host. */
    PASSKEY_RP_ID: z.string().min(1).optional(),
    /** Origin(s) passkey ceremonies run on, comma-separated; defaults to BETTER_AUTH_URL's. */
    PASSKEY_ORIGIN: list,
    OIDC_ISSUER: z.url().optional(),
    OIDC_CLIENT_ID: z.string().optional(),
    OIDC_CLIENT_SECRET: z.string().optional(),
    // Alert-to-issue loop (docs/product-analytics.md). Empty secret = webhook disabled (401);
    // the worker files the item (worker/tracker.py), a dry run without tracker credentials.
    POSTHOG_WEBHOOK_SECRET: z.string().optional(),
    /** PostHog app host for links in issues, e.g. https://eu.posthog.com */
    POSTHOG_APP_HOST: z.union([z.url(), z.literal('')]).optional(),
    POSTHOG_PROJECT_ID: z.string().optional(),
    // Feature flags (docs/feature-flags.md). Without POSTHOG_KEY a flag is its catalog default;
    // FLAGS_ON / FLAGS_OFF (comma-separated names) override everything, PostHog included.
    FLAGS_ON: list,
    FLAGS_OFF: list,
    /** PostHog project key (phc_...) and ingestion host, e.g. https://eu.i.posthog.com */
    POSTHOG_KEY: z.string().optional(),
    POSTHOG_HOST: z.union([z.url(), z.literal('')]).optional(),
    /** Optional project secret API key (feature_flag:read): local evaluation, no request per check. */
    POSTHOG_SECRET_KEY: z.string().optional(),
    /**
     * Presidio PII sidecar (compose profile `pii`), e.g. http://pii:8000. Set: survey answers are
     * redacted there and the hook fails closed (503) when it is down. Empty: emails masked only.
     */
    PII_REDACT_URL: z.union([z.url(), z.literal('')]).optional(),
    // Billing (docs/billing.md). Contour of new subscriptions; config/plans.json `contours`.
    BILLING_CONTOUR: z.string().default('en'),
    /** Contour of config/ai-models.json: which cost currencies the billing page shows. */
    AI_CONTOUR: z.string().default(''),
    /** llm-cli (subscriptions): the console signs in to Claude/ChatGPT there (admin-ai.ts). */
    LLM_CLI_URL: z.union([z.url(), z.literal('')]).optional(),
    LLM_CLI_TOKEN: z.string().optional(),
    STRIPE_SECRET_KEY: z.string().optional(),
    STRIPE_WEBHOOK_SECRET: z.string().optional(),
    /** Only for stripe-mock in tests/dev, e.g. http://localhost:12111; empty = api.stripe.com. */
    STRIPE_API_URL: z.union([z.url(), z.literal('')]).optional(),
    /** Shared with the worker: it asks /internal/rewards to apply money rewards through the
     * billing provider (docs/growth.md). Empty = route off; such rewards wait for operators. */
    INTERNAL_API_TOKEN: z.string().optional(),
    /** Connect Dub Partners instead of Stripe-native referrals (docs/growth.md); empty = native. */
    DUB_API_KEY: z.string().optional(),
    /** Only for tests; empty = https://api.dub.co. */
    DUB_API_URL: z.union([z.url(), z.literal('')]).optional(),
    // Service desk (docs/support.md). Every secret empty = that endpoint is off (401/404).
    CHATWOOT_URL: deskUrl,
    CHATWOOT_PUBLIC_URL: deskUrl,
    CHATWOOT_LEGACY_ORIGIN: deskUrl,
    CHATWOOT_INSTALL_ORIGINS: list.pipe(z.array(z.url({ protocol: /^https?$/ }))),
    /** Secret of the Chatwoot account webhook (Settings -> Integrations -> Webhooks). */
    CHATWOOT_WEBHOOK_SECRET: z.string().optional(),
    TAWK_CHAT_URL: z
      .string()
      .regex(/^https:\/\/tawk\.to\/chat\/[a-zA-Z0-9]+\/[a-zA-Z0-9]+\/?$/)
      .optional(),
    TAWK_WEBHOOK_SECRET: z.string().min(16).optional(),
    ZULIP_WEBHOOK_TOKEN: z
      .string()
      .regex(/^[a-zA-Z0-9]{16,128}$/)
      .optional(),
    /** HMAC token of the Chatwoot website inbox (identity validation of logged-in users). */
    CHATWOOT_HMAC_TOKEN: z.string().optional(),
    /** Secret of the GitHub `issues` webhook (return path: closed issue -> conversation note). */
    GITHUB_WEBHOOK_SECRET: z.string().optional(),
    /** Secret of the Plane webhook (`plane_wh_...`) and the project whose work items count. */
    PLANE_WEBHOOK_SECRET: z.string().optional(),
    PLANE_PROJECT_ID: z.string().optional(),
    /**
     * Lite Telegram support (docs/support.md "Lite: Telegram only", flag `telegram-support`). The
     * bot token also derives the webhook secret and the deep-link signing key (worker: the same).
     */
    TELEGRAM_SUPPORT_BOT_TOKEN: z.string().optional(),
    /** The forum supergroup the team answers in, e.g. -1001234567890. */
    TELEGRAM_SUPPORT_CHAT_ID: z.string().optional(),
    /** Secret of the Cal.com webhook (booking -> CRM activity, docs/crm.md); empty = off (401). */
    BOOKING_WEBHOOK_SECRET: z.string().optional(),
    // Operator console (docs/admin.md). Empty list = no operators, /api/admin answers 403.
    /** Emails of operators (support staff), comma-separated; `pnpm operators:sync` applies it. */
    OPERATOR_EMAILS: list.transform((l) => l.map((e) => e.toLowerCase())),
    /** Operator routes need a session younger than this (minutes); then sign in again. */
    OPERATOR_SESSION_MAX_AGE_MINUTES: z.coerce.number().int().positive().default(60),
    /** Length of a "view as user" session (minutes). */
    OPERATOR_IMPERSONATION_MINUTES: z.coerce.number().int().positive().max(240).default(30),
  })
  .refine((e) => e.NODE_ENV !== 'production' || !e.BETTER_AUTH_SECRET.startsWith('change-me'), {
    message: 'BETTER_AUTH_SECRET still has the example value',
    path: ['BETTER_AUTH_SECRET'],
  })
  .refine(
    (e) =>
      e.NODE_ENV !== 'production' || !e.WEBHOOK_ENCRYPTION_KEYS.some((k) => /change-me/.test(k)),
    {
      message: 'WEBHOOK_ENCRYPTION_KEYS still has the example value',
      path: ['WEBHOOK_ENCRYPTION_KEYS'],
    },
  )
  .refine(
    (e) => e.NODE_ENV !== 'production' || !e.POSTHOG_WEBHOOK_SECRET?.startsWith('local-dev'),
    {
      message: 'POSTHOG_WEBHOOK_SECRET still has the example value',
      path: ['POSTHOG_WEBHOOK_SECRET'],
    },
  )
  .refine(
    (e) =>
      e.NODE_ENV !== 'production' ||
      ![
        e.CHATWOOT_WEBHOOK_SECRET,
        e.CHATWOOT_HMAC_TOKEN,
        e.GITHUB_WEBHOOK_SECRET,
        e.BOOKING_WEBHOOK_SECRET,
        e.INTERNAL_API_TOKEN,
      ].some((v) => v?.startsWith('local-dev')),
    { message: 'a support secret still has an example value', path: ['CHATWOOT_WEBHOOK_SECRET'] },
  )
  .refine(
    (e) =>
      e.NODE_ENV !== 'production' ||
      ![e.STRIPE_SECRET_KEY, e.STRIPE_WEBHOOK_SECRET].some(
        (v) => v === 'sk_test_123' || v?.includes('local_dev'),
      ),
    { message: 'a billing secret still has the example value', path: ['STRIPE_SECRET_KEY'] },
  );

const parsed = schema.safeParse(process.env);
if (!parsed.success) {
  console.error(`Invalid environment:\n${z.prettifyError(parsed.error)}`);
  process.exit(1);
}

export const env = parsed.data;
export const allowedOrigins = [new URL(env.BETTER_AUTH_URL).origin, ...env.CORS_ORIGINS];
export const stackVersion = () =>
  env.STACK_CONFIG_REVISION
    ? `${env.STACK_CONFIG_REVISION}\n${env.STACK_MODES ?? ''}`
    : (env.STACK_MODES ?? '');
