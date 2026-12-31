// ORGFOLD-98. Only the host invokes this exchange through docker compose exec.
// HTTP can expire a waiting approval, but only the host can release a started claim.
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { stackPlans, stackUpdate, type Tx } from '@app/db';
import { isNotNull } from 'drizzle-orm';
import { z } from 'zod';
import { db, pool } from './db.ts';
import { env } from './env.ts';
import { closeFlags, isEnabled } from './flags.ts';

export const Version = z.string().regex(/^v(?:0|[1-9]\d{0,14})(?:\.(?:0|[1-9]\d{0,14})){2}$/);
const digest = z.string().regex(/^sha256:[a-f0-9]{64}$/);
export const Offer = z.strictObject({
  id: z.uuid(),
  from: Version,
  version: Version,
  stack: z.hex().length(64),
  manifest: z.hex().length(64),
  commit: z.hex().length(40),
  images: z.strictObject({ api: digest, web: digest, worker: digest, caldiy: digest.optional() }),
});
export const Report = z.object({
  offer: Offer.nullable(),
  reason: z
    .enum([
      'lookup',
      'busy',
      'unofficial',
      'unverified',
      'backups',
      'current',
      'missing',
      'contract',
    ])
    .nullable(),
  missing: z.array(z.string().regex(/^[A-Z][A-Z0-9_]*$/)),
});
export const Result = z.object({
  version: Version,
  missing: Report.shape.missing.optional(),
  components: z.array(z.string().regex(/^[a-z][a-z0-9-]*$/)).optional(),
  status: z.enum(['done', 'rolled-back', 'failed']),
  reason: z
    .enum([
      'missing',
      'changed',
      'expired',
      'components',
      'backup',
      'activation',
      'checks',
      'rollback',
      'interrupted',
      'lookup',
    ])
    .nullable(),
});
export const Phase = z.enum(['waiting', 'backing-up', 'updating', 'checking']);

// All readers serialize expiry with the host's first progress message. Once claimed,
// only host recovery can decide whether the installation is safe to unlock.
export async function lockUpdate(tx: Tx) {
  const [row] = await tx.select().from(stackUpdate).for('update');
  if (
    row?.phase !== 'waiting' ||
    (row.approvedAt && Date.now() - row.approvedAt.getTime() < 600_000)
  )
    return row;
  const offer = Report.nullable().parse(row.report)?.offer;
  const [expired] = await tx
    .update(stackUpdate)
    .set({
      phase: null,
      approvedAt: null,
      approvedBy: null,
      report: null,
      result: offer ? { version: offer.version, status: 'failed', reason: 'expired' } : null,
    })
    .returning();
  return expired;
}

export async function planBusy(tx: Tx) {
  return (
    (
      await tx
        .select({ id: stackPlans.id })
        .from(stackPlans)
        .where(isNotNull(stackPlans.applyRunId))
        .limit(1)
    ).length > 0
  );
}

const Message = z.discriminatedUnion('action', [
  z.object({ action: z.literal('poll') }),
  z.object({ action: z.literal('publish'), report: Report }),
  z.object({ action: z.literal('progress'), id: z.uuid(), phase: Phase.exclude(['waiting']) }),
  z.object({ action: z.literal('finish'), id: z.uuid(), result: Result }),
  z.object({ action: z.literal('deploy') }),
]);

export async function exchange(input: unknown) {
  const message = Message.parse(input);
  return db.transaction(async (tx) => {
    await tx.insert(stackUpdate).values({}).onConflictDoNothing();
    const row = await lockUpdate(tx);
    if (!row) throw new Error('missing update slot');
    const offer = Report.nullable().parse(row.report)?.offer;
    if (message.action === 'poll') {
      if (
        !row.phase &&
        !env.FLAGS_ON.includes('console-update') &&
        (!env.POSTHOG_KEY || env.FLAGS_OFF.includes('console-update'))
      )
        return { disabled: true };
      if (
        row.phase === 'waiting' &&
        (!row.approvedBy ||
          !(await isEnabled('console-update', { userId: row.approvedBy })) ||
          offer?.stack !== env.STACK_CONFIG_REVISION ||
          offer?.from !== process.env.STACK_RELEASE_VERSION ||
          process.env.STACK_BACKUPS_ENABLED !== '1' ||
          (await planBusy(tx)))
      ) {
        if (offer)
          await tx.update(stackUpdate).set({
            phase: null,
            approvedAt: null,
            approvedBy: null,
            report: null,
            result: { version: offer.version, status: 'failed', reason: 'changed' },
          });
        return {};
      }
      return { phase: row.phase, offer, reportedAt: row.reportedAt };
    }
    if (message.action === 'publish' || message.action === 'deploy') {
      if (row.phase) return { busy: true };
      const report =
        message.action === 'publish'
          ? message.report
          : { offer: null, reason: 'busy', missing: [] };
      await tx.update(stackUpdate).set({ report, reportedAt: new Date() });
      return {};
    }
    if (!row.phase || offer?.id !== message.id) {
      if (message.action === 'finish' && !row.phase) return {};
      throw new Error('update changed');
    }
    if (message.action === 'finish') {
      await tx.update(stackUpdate).set({
        report: null,
        phase: null,
        result: message.result,
        approvedBy: null,
        approvedAt: null,
      });
    } else {
      const previous = { 'backing-up': 'waiting', updating: 'backing-up', checking: 'updating' };
      if (row.phase !== previous[message.phase]) throw new Error('update changed');
      await tx.update(stackUpdate).set({ phase: message.phase });
    }
    return {};
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.stdout.write(JSON.stringify(await exchange(JSON.parse(readFileSync(0, 'utf8')))));
  } finally {
    await closeFlags();
    await pool.end();
  }
}
