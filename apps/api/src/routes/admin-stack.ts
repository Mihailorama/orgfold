import { createHash } from 'node:crypto';
import { oauthRefreshToken, schema, stackPlans, staffToolGrants, user } from '@app/db';
import { and, desc, eq, sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/node-postgres';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import type { Redis } from 'ioredis';
import { z } from 'zod';
import { db, pool } from '../db.ts';
import { env, stackVersion } from '../env.ts';
import { isEnabled } from '../flags.ts';
import { REAUTH_MAX_AGE_SECONDS } from '../mfa.ts';
import { isListedOperator } from '../operator-guard.ts';
import { getJson, putJson, s3Reachable } from '../s3.ts';
import {
  hasSolidtimeReport,
  installedSolidtimeReady,
  SolidtimeId,
  SolidtimeReport,
  solidtimeCrmCompanies,
  solidtimeCrmNote,
  solidtimeReady,
  solidtimeReport,
} from '../solidtime.ts';
import { STAFF_TOOL_ROLES, staffTools } from '../sso.ts';
import { catalog, connectFields, organizationIntegrations } from '../stack-catalog.ts';
import { StaffWorkspace, staffWorkspaceAssignments } from '../staff-sso.ts';
import { crmDeliveryStatus, startCrmSync, startStackPlan } from '../temporal.ts';
import { httpError } from '../tenant.ts';
import { encryptSecret } from '../webhook-secret.ts';
import {
  auditPlatform,
  ErrorBody,
  errorHandler,
  Id,
  iso,
  requireOperator,
} from './admin-common.ts';

/**
 * The company's stack in the operator console (docs/admin.md "Stack"): every component of
 * config/components.json with how it runs here and whether it answers now. Read only: changes
 * go through `pnpm run infra` on the admin's machine, which also writes STACK_MODES.
 */

/** A service to connect with a free or cheap tier (config/components.json `offers`). */
const Offer = z.object({
  name: z.string(),
  url: z.string(),
  free: z.string(),
  checked: z.string(),
});
const Mode = z.enum(['install', 'connect', 'skip']);
type Entered = NonNullable<typeof stackPlans.$inferSelect.connect>;
const Field = z.object({
  key: z.string(),
  label: z.string(),
  secret: z.boolean(),
  default: z.string().nullable(),
  /** Entered already: the plain value, or a secret's last 4 characters. */
  entered: z.string().nullable(),
});
const Action = z.object({
  component: z.string(),
  mode: Mode,
  fields: z.array(Field),
  offers: z.array(Offer),
});
const offersOf = (id: string) => catalog.find((c) => c.id === id)?.offers ?? [];
const toActions = (actions: { component: string; mode: string }[], entered: Entered) =>
  actions.map((a) => ({
    component: a.component,
    mode: a.mode as z.infer<typeof Mode>,
    fields:
      a.mode === 'connect'
        ? connectFields(a.component).map((f) => {
            const e = entered[a.component]?.[f.key];
            return {
              key: f.key,
              label: f.prompt,
              secret: Boolean(f.secret),
              default: f.default ?? null,
              entered: (f.secret ? e?.hint && `…${e.hint}` : e?.value) || null,
            };
          })
        : [],
    offers: a.mode === 'connect' ? offersOf(a.component) : [],
  }));

/**
 * Keys never go to the agent (its request is the model's input): a request that looks like it
 * carries one is refused, and the page points to the connect card. Known key shapes only.
 */
const KEY_LIKE =
  /\b(sk-[\w-]{16,}|sk_(live|test)_\w{10,}|(ghp|gho|github_pat)_\w{20,}|lin_api_[\w-]{16,}|xox[abpr]-[\w-]{10,}|AKIA[0-9A-Z]{16}|eyJ[\w-]{10,}\.[\w-]{10,}\.)|\b[a-zA-Z][\w+.-]{1,15}:\/\/[^\s/:@]{1,256}:[^\s/@]{1,256}@/;
const Status = z.enum(['up', 'down', 'unchecked']);
const Component = z.object({
  id: z.string(),
  title: z.string(),
  group: z.enum(['app', 'base', 'product', 'coding', 'tools']),
  description: z.string(),
  modes: z.array(Mode),
  mode: Mode.nullable(),
  url: z.string().nullable(),
  ramMiB: z.number().nullable(),
  requires: z.record(z.string(), z.array(z.string())),
  status: Status,
  offers: z.array(Offer),
});
const ReleaseVersion = z.string().regex(/^(?:\w[\w.-]{0,127}|sha256:[a-f0-9]{64})$/);
const Stack = z.object({
  profile: z.object({
    name: z.string(),
    address: z.string(),
    mailFrom: z.string().nullable(),
    paymentsConnected: z.boolean(),
  }),
  reported: z.boolean(),
  releaseVersion: ReleaseVersion.nullable(),
  backupsConfigured: z.boolean(),
  checkedAt: z.string(),
  components: z.array(Component),
  organizationIntegrations: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      description: z.string(),
      setup: z.literal('/settings/webhooks'),
    }),
  ),
  solidtimeReportConfigured: z.boolean().optional(),
  staffWorkspaces: z.array(StaffWorkspace),
});
export type StackComponent = z.infer<typeof Component>;

const solidtimeCompanyMappings = () =>
  solidtimeCrmCompanies(
    process.env.SOLIDTIME_CRM_ENABLED === 'true' ? process.env.SOLIDTIME_CRM_COMPANIES : undefined,
  );
const SolidtimeDestination = z.object({ clientId: z.uuid(), companyId: z.uuid() });

async function loadSolidtimeReport() {
  const mode = parseModes(env.STACK_MODES).get('solidtime');
  const report =
    (mode === 'connect' || mode === 'install') &&
    (await solidtimeReport(
      process.env.SOLIDTIME_URL,
      process.env.SOLIDTIME_API_TOKEN,
      process.env.SOLIDTIME_REPORT_ORG_ID,
      undefined,
      mode === 'install',
    ).catch(() => {
      throw httpError(502, 'Solidtime could not return the time report');
    }));
  if (!report) throw httpError(404, 'Solidtime reporting is not configured');
  return report;
}

const PlanRevision = z.hex().length(64);
function checkPlanRevision(revision: string, current: string) {
  if (revision !== current) {
    throw httpError(409, 'The plan changed. Reload the page and review it again.');
  }
}

const Plan = z.object({
  id: z.string(),
  revision: PlanRevision,
  request: z.string(),
  status: z.enum(['drafting', 'ready', 'failed', 'off', 'approved', 'applying', 'applied']),
  reply: z.string().nullable(),
  actions: z.array(Action),
  /** Made for the stack as it is now; false = it changed since, the plan cannot be approved. */
  current: z.boolean(),
  createdAt: z.string(),
  approvedAt: z.string().nullable(),
  appliedAt: z.string().nullable(),
});
type PlanRow = typeof stackPlans.$inferSelect;
const toPlan = (p: PlanRow): z.infer<typeof Plan> => {
  const actions = toActions(p.actions ?? [], p.connect ?? {});
  // Bind the displayed defaults and the stored ciphertext. Different keys can share a hint.
  const revision = createHash('sha256')
    .update(
      JSON.stringify([p.id, p.stackVersion, p.status, p.request, p.reply, actions, p.connect]),
    )
    .digest('hex');
  return {
    id: p.id,
    revision,
    request: p.request,
    status: p.applyRunId ? 'applying' : (p.status as z.infer<typeof Plan>['status']),
    reply: p.reply,
    actions,
    current: p.stackVersion === stackVersion(),
    createdAt: iso(p.createdAt) ?? '',
    approvedAt: iso(p.approvedAt),
    appliedAt: iso(p.appliedAt),
  };
};

/** STACK_MODES=postgres:install,smtp:connect,... (written by scripts/infra.mjs). */
export function parseModes(raw: string | undefined) {
  const modes = new Map<string, z.infer<typeof Mode>>();
  for (const pair of (raw ?? '').split(',')) {
    const [id, mode] = pair.trim().split(':');
    const m = Mode.safeParse(mode);
    if (id && m.success) modes.set(id, m.data);
  }
  return modes;
}

/** Up when the probe settles within 3 s (a blackholed endpoint must not hang the page). */
const ok = (p: Promise<unknown>) =>
  Promise.race([
    p,
    new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 3000).unref()),
  ]).then(
    () => 'up' as const,
    () => 'down' as const,
  );

/** Check the configured entry point, including a redirect to sign-in. */
async function site(url: string): Promise<z.infer<typeof Status>> {
  try {
    const response = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(3000) });
    const location = response.headers.get('location');
    const redirect =
      location && [301, 302, 303, 307, 308].includes(response.status)
        ? URL.parse(location, url)
        : null;
    await response.body?.cancel().catch(() => {});
    return response.ok || redirect?.protocol === 'https:' || redirect?.protocol === 'http:'
      ? 'up'
      : 'down';
  } catch {
    return 'down';
  }
}

function check(redis: Redis, id: string, mode: string | null, url: string | null) {
  if (mode === 'skip' || mode === null) return Promise.resolve('unchecked' as const);
  if (id === 'core') return ok(Promise.all([db.execute(sql`select 1`), redis.ping()]));
  if (id === 'postgres') return ok(db.execute(sql`select 1`));
  if (id === 's3') return ok(s3Reachable());
  if (id === 'solidtime' && mode === 'install') return ok(installedSolidtimeReady());
  if (id === 'solidtime')
    return solidtimeReady(url ?? undefined, process.env.SOLIDTIME_API_TOKEN).then((ready) =>
      ready ? ('up' as const) : ('down' as const),
    );
  if (url) return site(url);
  return Promise.resolve('unchecked' as const);
}

export const adminStackRoutes: FastifyPluginAsyncZod<{ redis: Redis }> = async (app, { redis }) => {
  app.setErrorHandler(errorHandler);
  const access = { preHandler: requireOperator, schema: { tags: ['admin'], hide: true } };
  const ToolRole = z.enum(STAFF_TOOL_ROLES);
  app.get(
    '/stack/access/:id',
    {
      ...access,
      schema: {
        ...access.schema,
        params: Id,
        response: {
          200: z.object({
            operator: z.boolean(),
            tools: z.array(
              z.object({
                id: z.string(),
                name: z.string(),
                connected: z.boolean(),
                roles: z.array(ToolRole),
                role: ToolRole.nullable(),
              }),
            ),
          }),
        },
      },
    },
    async (req) => {
      const [person] = await db.select().from(user).where(eq(user.id, req.params.id));
      if (!person) throw httpError(404, 'no such user');
      const grants = await db
        .select()
        .from(staffToolGrants)
        .where(eq(staffToolGrants.userId, person.id));
      const operator = isListedOperator(person);
      return {
        operator,
        tools: staffTools
          .map((tool) => ({
            ...tool,
            roles: [...tool.roles],
            role: grants.find((grant) => grant.toolId === tool.id)?.role ?? null,
          }))
          .filter((tool) => tool.role || (!operator && tool.connected)),
      };
    },
  );
  app.put(
    '/stack/access/:id/:tool',
    {
      ...access,
      schema: {
        ...access.schema,
        params: Id.extend({ tool: z.string().min(1).max(100) }),
        body: z.object({ role: ToolRole.nullable() }),
        response: { 200: z.object({ role: ToolRole.nullable() }) },
      },
    },
    async (req) => {
      if (!req.operator.mfaVerified) {
        throw httpError(403, 'sign in with a two-factor code to change tool access');
      }
      const { id, tool: toolId } = req.params;
      const { role } = req.body;
      const tool = staffTools.find((t) => t.id === toolId);
      if (!tool || (role && !tool.connected)) {
        throw httpError(404, 'team access is unavailable for this tool');
      }
      if (role && !tool.roles.includes(role))
        throw httpError(400, 'role is unavailable for this tool');
      await db.transaction(async (tx) => {
        const [person] = await tx.select().from(user).where(eq(user.id, id)).for('key share');
        if (!person) throw httpError(404, 'no such user');
        if (role && !(await isEnabled('staff-tool-access', { userId: id })))
          throw httpError(404, 'team access is unavailable for this person');
        if (role && isListedOperator(person))
          throw httpError(409, 'operators already have access to all tools');
        if (role) {
          await tx
            .insert(staffToolGrants)
            .values({ userId: id, toolId, role })
            .onConflictDoUpdate({
              target: [staffToolGrants.userId, staffToolGrants.toolId],
              set: { role },
            });
        } else {
          await tx
            .delete(staffToolGrants)
            .where(and(eq(staffToolGrants.userId, id), eq(staffToolGrants.toolId, toolId)));
          if (!isListedOperator(person))
            await tx
              .update(oauthRefreshToken)
              .set({ revoked: new Date() })
              .where(and(eq(oauthRefreshToken.userId, id), eq(oauthRefreshToken.clientId, toolId)));
        }
        await auditPlatform(
          tx,
          req,
          role ? 'staff_tool.grant' : 'staff_tool.revoke',
          [id, toolId, ...(role ? [role] : [])].join(':'),
        );
      });
      return { role };
    },
  );
  app.get(
    '/stack',
    {
      preHandler: requireOperator,
      schema: { tags: ['admin'], hide: true, response: { 200: Stack } },
    },
    async () => {
      const modes = parseModes(env.STACK_MODES);
      const version = process.env.STACK_RELEASE_VERSION;
      const release =
        !version || version === 'pinned'
          ? /(?:^|@)(sha256:[a-f0-9]{64})$/.exec(process.env.STACK_API_IMAGE ?? '')?.[1]
          : version;
      const components = await Promise.all(
        catalog.map(async (c) => {
          const mode = modes.get(c.id) ?? null;
          // "Open" only for tools people use in a browser; S3's site is an API endpoint. A connected
          // tool whose connect field is the same site key (wiki: AppFlowy) opens there.
          const key =
            (mode === 'install' || mode === 'connect') && c.id !== 's3'
              ? ((mode === 'connect' ? c.connectSite : undefined) ?? c.install?.site)
              : undefined;
          const url = (key && z.url().safeParse(process.env[key]).data) || null;
          return {
            id: c.id,
            title: c.title,
            // find() keeps the literal type; tsc widens a narrowed `c.group` to string here.
            group:
              c.id === 'core'
                ? ('app' as const)
                : ((['base', 'product', 'coding'] as const).find((g) => g === c.group) ??
                  ('tools' as const)),
            // Doc pointers help at setup, not here: "(Vaultwarden; docs/secrets.md)" -> "(Vaultwarden)".
            description: c.description
              .replace(/;\s*docs\/[\w./-]+/g, '')
              .replace(/\s*\(docs\/[\w./-]+\)/g, ''),
            modes: (c.plan === false ? [] : c.modes) as z.infer<typeof Mode>[],
            mode,
            url,
            ramMiB: c.install?.ramMiB ?? null,
            requires: c.requires ?? {},
            offers: c.offers ?? [],
            status: await check(redis, c.id, mode, url),
          };
        }),
      );
      return {
        profile: {
          name: env.APP_NAME,
          address: new URL(env.BETTER_AUTH_URL).origin,
          mailFrom: env.MAIL_FROM ?? null,
          paymentsConnected: Boolean(env.STRIPE_SECRET_KEY && env.STRIPE_WEBHOOK_SECRET),
        },
        reported: modes.size > 0,
        releaseVersion: ReleaseVersion.safeParse(release).data ?? null,
        backupsConfigured: process.env.STACK_BACKUPS_ENABLED === '1',
        checkedAt: new Date().toISOString(),
        components,
        organizationIntegrations,
        ...(modes.get('solidtime') === 'connect' || modes.get('solidtime') === 'install'
          ? {
              solidtimeReportConfigured: hasSolidtimeReport(
                process.env.SOLIDTIME_URL,
                process.env.SOLIDTIME_API_TOKEN,
                process.env.SOLIDTIME_REPORT_ORG_ID,
                modes.get('solidtime') === 'install',
              ),
            }
          : {}),
        staffWorkspaces: await staffWorkspaceAssignments(),
      };
    },
  );

  app.get(
    '/stack/solidtime',
    {
      preHandler: requireOperator,
      schema: { hide: true, response: { 200: SolidtimeReport, 404: ErrorBody, 502: ErrorBody } },
    },
    async (_req, reply) => {
      reply.header('cache-control', 'no-store');
      const report = await loadSolidtimeReport();
      const companies = solidtimeCompanyMappings();
      return {
        ...report,
        ...(companies === null && { crmConfigurationInvalid: true as const }),
        clients: report.clients.map((client) => {
          const companyId = client.id && companies?.[client.id];
          return companyId
            ? {
                ...client,
                crm: { companyId, revision: solidtimeCrmNote(report, client, companyId).revision },
              }
            : client;
        }),
      };
    },
  );
  app.post(
    '/stack/solidtime/crm',
    {
      preHandler: requireOperator,
      schema: {
        hide: true,
        body: z.object({
          clientId: SolidtimeId,
          revision: z.hex().length(64),
          periodEnd: z.iso.date(),
        }),
        response: {
          202: z.object({ status: z.enum(['queued', 'delivered']) }),
          401: ErrorBody,
          404: ErrorBody,
          409: ErrorBody,
          502: ErrorBody,
        },
      },
    },
    async (req, reply) => {
      if (Date.now() - req.operator.signedInAt > REAUTH_MAX_AGE_SECONDS * 1000) {
        throw httpError(
          401,
          'Publishing hours needs a recent sign-in. Sign in again and reload the report.',
        );
      }
      const { clientId, revision, periodEnd } = req.body;
      const companyId = solidtimeCompanyMappings()?.[clientId];
      if (!companyId) throw httpError(404, 'This client has no CRM company mapping');
      const eventId = `solidtime:${revision}`;
      const solidtimeKey = `crm-solidtime/${periodEnd}/${revision}.json`;
      const connection = await pool.connect();
      let locked = false;
      let discard = true;
      try {
        const lock = await connection.query<{ acquired: boolean }>(
          'select pg_try_advisory_lock(hashtextextended($1, 0)) as acquired',
          [eventId],
        );
        discard = false;
        locked = lock.rows[0]?.acquired === true;
        if (!locked)
          throw httpError(409, 'This report is already being queued. Try again in a moment.');
        const existing = await crmDeliveryStatus(eventId);
        const retained = await getJson(env.S3_BUCKET, solidtimeKey);
        let snapshot: ReturnType<typeof solidtimeCrmNote>['note'] | undefined;
        if (existing || retained !== null) {
          const stored = SolidtimeDestination.safeParse(retained);
          if (
            !stored.success ||
            stored.data.clientId !== clientId ||
            stored.data.companyId !== companyId
          ) {
            throw httpError(409, 'The approved report expired or its CRM destination changed.');
          }
          if (existing === 'queued' || existing === 'delivered')
            return reply.code(202).send({ status: existing });
        } else {
          const report = await loadSolidtimeReport();
          const client = report.clients.find((row) => row.id === clientId);
          if (!client || report.end.slice(0, 10) !== periodEnd)
            throw httpError(409, 'The time report changed. Reload it before publishing.');
          const preview = solidtimeCrmNote(report, client, companyId);
          if (preview.revision !== revision)
            throw httpError(409, 'The time report changed. Reload it before publishing.');
          snapshot = preview.note;
        }
        if (snapshot) await putJson(solidtimeKey, { clientId, ...snapshot });
        // Keep the session lock while committing the approval, then dispatch the external write.
        await drizzle({ client: connection, schema }).transaction((tx) =>
          auditPlatform(tx, req, 'solidtime.crm.approved', revision),
        );
        const started = await startCrmSync({
          kind: 'solidtime.report',
          eventId,
          solidtimeKey,
          solidtimeCompanyId: companyId,
        });
        const status = started ? 'queued' : await crmDeliveryStatus(eventId);
        if (status !== 'queued' && status !== 'delivered')
          throw httpError(409, 'CRM delivery failed. Confirm again to retry.');
        return reply.code(202).send({ status });
      } finally {
        try {
          if (locked) {
            const unlock = await connection.query<{ released: boolean }>(
              'select pg_advisory_unlock(hashtextextended($1, 0)) as released',
              [eventId],
            );
            discard = unlock.rows[0]?.released !== true;
          }
        } catch {
          discard = true;
        }
        connection.release(discard);
      }
    },
  );

  // "Plan a change" (docs/admin.md): the agent turns a request into catalog actions; nothing on
  // the servers changes here. The admin approves with a recent sign-in (email code + 2FA), and
  // `pnpm run infra -- apply <id>` on their machine runs it once, as approved.
  app.get(
    '/stack/plans',
    {
      preHandler: requireOperator,
      schema: { tags: ['admin'], hide: true, response: { 200: z.array(Plan) } },
    },
    async () =>
      (await db.select().from(stackPlans).orderBy(desc(stackPlans.createdAt)).limit(20)).map(
        toPlan,
      ),
  );
  app.post(
    '/stack/plans',
    {
      preHandler: requireOperator,
      schema: {
        tags: ['admin'],
        hide: true,
        // A request for the agent, or one catalog action picked on the page (no agent).
        body: z.union([
          z.object({ request: z.string().trim().min(3).max(2000) }),
          z.object({ component: z.string(), mode: Mode }),
        ]),
        response: { 201: Plan, 400: ErrorBody, 409: ErrorBody },
      },
    },
    async (req, reply) => {
      if (!stackVersion() || (env.NODE_ENV === 'production' && !env.STACK_CONFIG_REVISION)) {
        throw httpError(409, 'this server has not reported its components yet (Stack page)');
      }
      const base = { stackVersion: stackVersion(), createdBy: req.operator.id };
      if ('component' in req.body) {
        const { component, mode } = req.body;
        const c = catalog.find((x) => x.id === component);
        if (!c || c.tier === 'core' || c.plan === false || !c.modes.includes(mode)) {
          throw httpError(400, 'not an action of the catalog');
        }
        if ((parseModes(env.STACK_MODES).get(component) ?? 'skip') === mode) {
          throw httpError(409, 'it already runs that way');
        }
        const [row] = await db
          .insert(stackPlans)
          .values({
            ...base,
            request: `${mode === 'install' ? 'Install' : mode === 'connect' ? 'Connect' : 'Remove'} ${c.title}`,
            status: 'ready',
            actions: [{ component, mode }],
          })
          .returning();
        if (!row) throw new Error('insert returned no row');
        return reply.code(201).send(toPlan(row));
      }
      if (KEY_LIKE.test(req.body.request)) {
        throw httpError(
          400,
          "this looks like a key or password, and requests go to the agent: leave it out, and enter it in the plan's connect card",
        );
      }
      const [row] = await db
        .insert(stackPlans)
        .values({ ...base, request: req.body.request })
        .returning();
      if (!row) throw new Error('insert returned no row');
      try {
        await startStackPlan({ planId: row.id });
      } catch (err) {
        // Not left "drafting" forever (the page polls while a plan drafts).
        await db
          .update(stackPlans)
          .set({ status: 'failed', reply: 'Could not start the planning agent. Try again later.' })
          .where(eq(stackPlans.id, row.id));
        throw err;
      }
      return reply.code(201).send(toPlan(row));
    },
  );
  app.post(
    '/stack/plans/:id/approve',
    {
      preHandler: requireOperator,
      schema: {
        tags: ['admin'],
        hide: true,
        params: Id,
        body: z.object({ revision: PlanRevision }),
        response: { 200: Plan, 400: ErrorBody, 401: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      if (
        !req.operator.mfaVerified ||
        Date.now() - req.operator.signedInAt > REAUTH_MAX_AGE_SECONDS * 1000
      ) {
        throw httpError(401, 'approving needs a recent sign-in: sign in again, then approve');
      }
      return db.transaction(async (tx) => {
        const [plan] = await tx
          .select()
          .from(stackPlans)
          .where(eq(stackPlans.id, req.params.id))
          .for('update');
        if (!plan) throw httpError(404, 'no such plan');
        const reviewed = toPlan(plan);
        if (!reviewed.current || (env.NODE_ENV === 'production' && !env.STACK_CONFIG_REVISION)) {
          throw httpError(409, 'the stack changed since this plan was made: ask again');
        }
        if (plan.status !== 'ready' || !plan.actions?.length) {
          throw httpError(409, 'only a ready plan with actions can be approved');
        }
        checkPlanRevision(req.body.revision, reviewed.revision);
        const connect = structuredClone(plan.connect ?? {});
        for (const action of reviewed.actions) {
          for (const field of action.fields) {
            if (field.entered !== null) continue;
            if (field.default === null || field.secret || field.default.includes('{')) {
              throw httpError(409, 'fill in the required connection fields before approval');
            }
            const values = connect[action.component] ?? {};
            values[field.key] = { value: field.default };
            connect[action.component] = values;
          }
        }

        const [row] = await tx
          .update(stackPlans)
          .set({ status: 'approved', approvedBy: req.operator.id, approvedAt: new Date(), connect })
          .where(and(eq(stackPlans.id, plan.id), eq(stackPlans.status, 'ready')))
          .returning();
        if (!row) throw httpError(409, 'only a ready plan with actions can be approved');
        await auditPlatform(tx, req, 'stack_plan.approved', row.id);
        return toPlan(row);
      });
    },
  );

  // The connect card: what a `connect` action needs, entered here so apply does not ask for it.
  // Secrets are encrypted at once and never shown again (only their last 4 characters).
  app.put(
    '/stack/plans/:id/connect/:component',
    {
      preHandler: requireOperator,
      schema: {
        tags: ['admin'],
        hide: true,
        params: Id.extend({ component: z.string() }),
        body: z.object({
          revision: PlanRevision,
          values: z.record(z.string(), z.string().trim().min(1).max(4096)),
        }),
        response: { 200: Plan, 400: ErrorBody, 404: ErrorBody, 409: ErrorBody },
      },
    },
    async (req) => {
      const { id, component } = req.params;
      return db.transaction(async (tx) => {
        const [plan] = await tx
          .select()
          .from(stackPlans)
          .where(eq(stackPlans.id, id))
          .for('update');
        if (!plan) throw httpError(404, 'no such plan');
        if (plan.applyRunId || !['ready', 'approved'].includes(plan.status)) {
          throw httpError(409, 'only a plan that has not run yet takes values');
        }
        const reviewed = toPlan(plan);
        if (!reviewed.current) {
          throw httpError(409, 'the stack changed since this plan was made: ask again');
        }
        checkPlanRevision(req.body.revision, reviewed.revision);
        const fields = plan.actions?.some((a) => a.component === component && a.mode === 'connect')
          ? connectFields(component)
          : [];
        if (!fields.length) throw httpError(400, 'this plan does not connect that component');
        const mine = { ...plan.connect?.[component] };
        for (const [key, v] of Object.entries(req.body.values)) {
          const f = fields.find((x) => x.key === key);
          if (!f) throw httpError(400, `unknown field ${key}`);
          if (f.validate && !new RegExp(f.validate).test(v)) throw httpError(400, f.prompt);
          if (v.includes('$') || /[\r\n]/.test(v))
            throw httpError(400, `${key}: no $ or line breaks`);
          mine[key] = f.secret
            ? {
                cipher: encryptSecret(v, `stack-plan/${id}/${component}/${key}`),
                hint: v.slice(-4),
              }
            : { value: v };
        }
        const [row] = await tx
          .update(stackPlans)
          // New values were not approved: an approved plan goes back to waiting for approval.
          .set({
            connect: { ...plan.connect, [component]: mine },
            status: 'ready',
            approvedBy: null,
            approvedAt: null,
          })
          .where(eq(stackPlans.id, id))
          .returning();
        if (!row) throw new Error('update returned no row');
        await auditPlatform(tx, req, 'stack_plan.connect_entered', id);
        return toPlan(row);
      });
    },
  );
};
