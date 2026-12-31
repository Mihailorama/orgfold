// `pnpm run infra -- apply <id>` reads an approved plan through this over SSH (docs/admin.md
// "Plan a change"): `docker compose exec -T api node apps/api/src/stack-plan.ts get|claim|release|applied <id>`.
// SSH to the server is the authorization; the host updater handles only releases (ADR 0034).
import { createHash } from 'node:crypto';
import { stackPlans } from '@app/db';
import { and, eq } from 'drizzle-orm';
import { db, pool } from './db.ts';
import { env, stackVersion } from './env.ts';
import { catalog, connectFields } from './stack-catalog.ts';
import { lockUpdate } from './stack-update.ts';
import { openSecret } from './webhook-secret.ts';

const [cmd, id, run, expected] = process.argv.slice(2);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
if (
  !id ||
  !uuid.test(id) ||
  !['get', 'claim', 'release', 'applied'].includes(cmd ?? '') ||
  (cmd !== 'get' && !uuid.test(run ?? '')) ||
  (cmd === 'claim' && !/^[0-9a-f]{64}$/.test(expected ?? ''))
) {
  process.stderr.write(
    'usage: stack-plan.ts get <plan id> | claim <plan id> <run id> <revision> | release|applied <plan id> <run id>\n',
  );
  process.exit(2);
}
const liveVersion = env.STACK_CONFIG_REVISION ?? env.STACK_MODES ?? '';
const revision = (p: typeof stackPlans.$inferSelect) =>
  createHash('sha256')
    .update(
      JSON.stringify([
        p.approvedAt,
        p.approvedBy,
        p.stackVersion,
        p.actions,
        p.connect,
        liveVersion,
      ]),
    )
    .digest('hex');

function hasCompleteApproval(plan: typeof stackPlans.$inferSelect) {
  return (
    Boolean(plan.actions?.length) &&
    plan.actions!.every(({ component, mode }) => {
      const entry = catalog.find((c) => c.id === component);
      if (!entry || entry.tier === 'core' || entry.plan === false || !entry.modes.includes(mode)) {
        return false;
      }
      if (mode !== 'connect') return true;
      const values = plan.connect?.[component];
      return connectFields(component).every(({ key, secret }) =>
        Boolean(secret ? values?.[key]?.cipher : values?.[key]?.value),
      );
    })
  );
}

const incomplete = 'approval does not contain all catalog actions and values; create a new plan';

const plan = await db
  .transaction(async (tx) => {
    const [row] = await tx.select().from(stackPlans).where(eq(stackPlans.id, id)).for('update');
    if (
      row?.status === 'approved' &&
      !row.applyRunId &&
      (cmd === 'get' || cmd === 'claim') &&
      !hasCompleteApproval(row)
    )
      throw new Error(incomplete);
    if (cmd === 'get') return row;
    if (row?.status !== 'approved') return;
    if (cmd === 'claim') {
      const update = await lockUpdate(tx);
      if (update?.phase) return;
      if (
        row.applyRunId ||
        (env.NODE_ENV === 'production' && !env.STACK_CONFIG_REVISION) ||
        (env.STACK_CONFIG_REVISION && row.stackVersion !== stackVersion()) ||
        revision(row) !== expected
      )
        return;
      // The partial unique index prevents two different plans from running on this installation.
      const [claimed] = await tx
        .update(stackPlans)
        .set({ applyRunId: run })
        .where(eq(stackPlans.id, id))
        .returning();
      return claimed;
    }
    if (row.applyRunId !== run) return;
    const [updated] = await tx
      .update(stackPlans)
      .set(
        cmd === 'applied'
          ? { status: 'applied', appliedAt: new Date(), connect: null, applyRunId: null }
          : { applyRunId: null },
      )
      .where(and(eq(stackPlans.id, id), eq(stackPlans.applyRunId, run ?? '')))
      .returning();
    return updated;
  })
  .catch((err: unknown) => {
    if (err instanceof Error && err.message === incomplete) {
      process.stderr.write(`${incomplete}\n`);
      return;
    }
    if (
      err instanceof Error &&
      'cause' in err &&
      typeof err.cause === 'object' &&
      err.cause &&
      'constraint' in err.cause &&
      err.cause.constraint === 'stack_plans_one_apply'
    ) {
      process.stderr.write('another plan is already being applied\n');
      return;
    }
    throw err;
  })
  .finally(() => pool.end());
if (!plan) {
  process.stderr.write(
    cmd === 'get' ? 'no such plan\n' : 'approval changed or apply claim no longer matches\n',
  );
  process.exit(1);
}
// What the operator entered in the connect cards, secrets decrypted for apply's env (sops, stdin).
const connect = Object.fromEntries(
  Object.entries(
    (cmd === 'get' && !plan.applyRunId && plan.status === 'approved' && plan.connect) || {},
  ).map(([component, fields]) => [
    component,
    Object.fromEntries(
      Object.entries(fields).map(([key, f]) => [
        key,
        f.cipher ? openSecret(f.cipher, `stack-plan/${id}/${component}/${key}`) : f.value,
      ]),
    ),
  ]),
);
process.stdout.write(
  `${JSON.stringify({
    status: plan.applyRunId ? 'applying' : plan.status,
    applyRunId: plan.applyRunId,
    actions: plan.actions,
    stackVersion: plan.stackVersion.split('\n')[0],
    liveModes: env.STACK_MODES ?? '',
    liveVersion,
    connect,
    revision: revision(plan),
  })}\n`,
);
