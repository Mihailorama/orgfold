import { isDeepStrictEqual } from 'node:util';
import { stackUpdate, type Tx } from '@app/db';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../db.ts';
import { env } from '../env.ts';
import { isEnabled } from '../flags.ts';
import { REAUTH_MAX_AGE_SECONDS } from '../mfa.ts';
import { lockUpdate, Offer, Phase, planBusy, Report, Result, Version } from '../stack-update.ts';
import { httpError } from '../tenant.ts';
import { auditPlatform, errorHandler, requireOperator } from './admin-common.ts';

const Latest = z.object({ version: Version, notes: z.string() });
const View = z.object({
  latest: Latest.nullable(),
  offer: Offer.nullable(),
  missing: Report.shape.missing,
  reason: Report.shape.reason
    .unwrap()
    .or(z.enum(['absent', 'offline', 'pending']))
    .nullable(),
  phase: Phase.nullable(),
  result: Result.nullable(),
  target: Version.nullable(),
});
let cached: { until: number; release: z.infer<typeof Latest> | null } | undefined;
async function lookup(refresh = false) {
  if (!refresh && cached && cached.until > Date.now()) return cached.release;
  const release = await fetchLatest().catch(() => null);
  cached = { until: Date.now() + (release ? 300_000 : 60_000), release };
  return release;
}

// Keep release-please headings and prose. The UI renders the result as a text node.
function plainNotes(body: string) {
  return body
    .replace(/\r\n/g, '\n')
    .replace(/\[([^[\]\n]*)\]\([^\n)]*\)/g, '$1')
    .replace(/\((?:#\d+|[a-f0-9]{7,40})\)|#\d+\b|\b[a-f0-9]{40}\b/gi, '')
    .replaceAll('**', '')
    .replace(/^#{1,6} +/gm, '')
    .replace(/^[-*] +/gm, '• ')
    .replace(/[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replaceAll('\n\n• ', '\n• ')
    .trim();
}

async function fetchLatest() {
  const signal = AbortSignal.timeout(6000);
  let latest: z.infer<typeof Latest> | undefined;
  for (let page = 1; ; page++) {
    const response = await fetch(
      `https://api.github.com/repos/Mihailorama/orgfold/releases?per_page=100&page=${page}`,
      { signal, redirect: 'error' },
    );
    if (!response.ok) throw new Error('release lookup failed');
    const items = z
      .array(
        z.object({
          tag_name: z.string(),
          body: z.string().nullish(),
          draft: z.boolean().optional(),
          prerelease: z.boolean().optional(),
        }),
      )
      .parse(await response.json());
    for (const item of items) {
      if (item.draft || item.prerelease || !Version.safeParse(item.tag_name).success) continue;
      if (!latest || item.tag_name.localeCompare(latest.version, 'en', { numeric: true }) > 0)
        latest = { version: item.tag_name, notes: item.body ?? '' };
    }
    if (items.length < 100) break;
  }
  return latest ? { version: latest.version, notes: plainNotes(latest.notes) } : null;
}

async function view(tx: Tx, latest: z.infer<typeof Latest> | null): Promise<z.infer<typeof View>> {
  const row = await lockUpdate(tx);
  const report = Report.nullable().parse(row?.report ?? null);
  const offer = report?.offer;
  const phase = Phase.nullable().parse(row?.phase ?? null);
  const result = Result.nullable().parse(row?.result ?? null);
  let reason: z.infer<typeof View>['reason'] = report?.reason ?? null;
  if (!row) reason = 'absent';
  else if (Date.now() - row.reportedAt.getTime() > 180_000) reason = 'offline';
  else if (await planBusy(tx)) reason = 'busy';
  else if (!latest) reason = 'lookup';
  else if (
    reason === 'current' &&
    latest.version.localeCompare(process.env.STACK_RELEASE_VERSION ?? '', 'en', { numeric: true }) >
      0
  )
    reason = 'pending';
  else if (!reason && !phase) {
    if (!offer || latest.version !== offer.version) reason = 'pending';
    else if (process.env.STACK_BACKUPS_ENABLED !== '1') reason = 'backups';
    else if (
      offer.stack !== env.STACK_CONFIG_REVISION ||
      offer.from !== process.env.STACK_RELEASE_VERSION ||
      offer.version.localeCompare(offer.from, 'en', { numeric: true }) <= 0
    )
      reason = 'unverified';
  }
  return {
    latest,
    offer: !reason && !phase ? (offer ?? null) : null,
    reason,
    missing: report?.missing ?? [],
    phase,
    result: phase ? null : result,
    target: offer?.version ?? null,
  };
}

export const adminUpdateRoutes: FastifyPluginAsyncZod = async (app) => {
  app.setErrorHandler(errorHandler);
  app.addHook('preHandler', requireOperator);
  app.addHook('preHandler', async (req, reply) => {
    if (!(await isEnabled('console-update', { userId: req.operator.id })))
      throw httpError(404, 'not found');
    reply.header('cache-control', 'no-store');
  });
  app.get('/stack/update', { schema: { hide: true, response: { 200: View } } }, async () => {
    const latest = await lookup();
    return db.transaction((tx) => view(tx, latest));
  });
  app.post(
    '/stack/update',
    {
      schema: {
        hide: true,
        body: Offer,
        response: { 202: z.object({ status: z.literal('waiting') }) },
      },
    },
    async (req, reply) => {
      if (
        !req.operator.mfaVerified ||
        Date.now() - req.operator.signedInAt > REAUTH_MAX_AGE_SECONDS * 1000
      )
        throw httpError(401, 'approving needs a recent sign-in: sign in again, then approve');
      const latest = await lookup(true);
      await db.transaction(async (tx) => {
        const current = await view(tx, latest);
        if (!isDeepStrictEqual(req.body, current.offer))
          throw httpError(409, 'Update unavailable. Check the release again.');
        await tx.update(stackUpdate).set({
          phase: 'waiting',
          approvedAt: new Date(),
          approvedBy: req.operator.id,
          result: null,
        });
        await auditPlatform(tx, req, 'stack_update.approved', JSON.stringify(req.body));
      });
      return reply.code(202).send({ status: 'waiting' });
    },
  );
};
