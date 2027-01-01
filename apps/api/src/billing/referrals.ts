import { randomInt } from 'node:crypto';
import { auditLog, member, organization, subscriptions, user, withOrg } from '@app/db';
import * as Sentry from '@sentry/node-core';
import { WorkflowNotFoundError } from '@temporalio/client';
import { and, eq, isNull } from 'drizzle-orm';
import { db } from '../db.ts';
import { env } from '../env.ts';
import { isEnabled } from '../flags.ts';
import { rewardWorkflowId, temporal } from '../temporal.ts';
import { dub } from './dub.ts';
import { type BillingEvent, ProviderNotConfigured } from './provider.ts';
import { providerOf } from './registry.ts';
import { rewards, triggerRewards } from './rewards.ts';

/** What the sign-up form may store as `user.referralCode`: a code or Dub's click id. */
export const cleanReferral = (v: unknown) =>
  typeof v === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(v) ? v : null;

/** After `userId` created `orgId` (auth.ts): attributes it to the referrer, once. Never throws. */
export async function attachReferral(orgId: string, userId: string) {
  try {
    if (!(await isEnabled('referrals', { userId, orgId }))) return;
    const [u] = await db.select({ code: user.referralCode }).from(user).where(eq(user.id, userId));
    if (!u?.code) return;
    await db.update(user).set({ referralCode: null }).where(eq(user.id, userId)); // first org only
    let referredBy: string;
    const d = dub();
    if (d) {
      await d.trackLead(u.code, orgId);
      referredBy = 'dub';
    } else {
      const [ref] = await db
        .select({ id: organization.id })
        .from(organization)
        .where(eq(organization.referralCode, u.code));
      if (!ref || ref.id === orgId) return;
      // Self-referral: a member of the referring org cannot refer a new org of their own.
      const [own] = await db
        .select({ id: member.id })
        .from(member)
        .where(and(eq(member.organizationId, ref.id), eq(member.userId, userId)));
      if (own) return;
      referredBy = ref.id;
    }
    await db
      .update(organization)
      .set({ referredBy })
      .where(and(eq(organization.id, orgId), isNull(organization.referredBy)));
  } catch (err) {
    Sentry.captureException(err);
  }
}

/** Uppercase letters and digits without look-alikes, also valid as promotion codes. */
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const newCode = () =>
  Array.from({ length: 10 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');

/** Keep the native code or Dub partner link on the org. Native links need no billing adapter. */
export async function referralLink(org: { id: string; name: string }, adminEmail: string) {
  const [row] = await db
    .select({ code: organization.referralCode, link: organization.referralLink })
    .from(organization)
    .where(eq(organization.id, org.id));
  const d = dub();
  if (d) {
    if (row?.link) return { via: 'dub' as const, link: row.link };
    const link = await d
      .partnerLink({ orgId: org.id, name: org.name, email: adminEmail })
      .catch((err) => void Sentry.captureException(err));
    if (link) {
      await db.update(organization).set({ referralLink: link }).where(eq(organization.id, org.id));
    }
    return { via: 'dub' as const, link: link ?? null };
  }
  let code = row?.code ?? null;
  if (!code) {
    const [set] = await db
      .update(organization)
      .set({ referralCode: newCode() })
      .where(and(eq(organization.id, org.id), isNull(organization.referralCode)))
      .returning({ code: organization.referralCode });
    if (!set?.code) return referralLink(org, adminEmail); // a concurrent request set it
    code = set.code;
  }
  return { via: 'native' as const, link: `${env.BETTER_AUTH_URL}/sign-in?ref=${code}` };
}

/** For checkout: the referrer's promotion code, if this org was referred natively. */
export async function checkoutReferral(orgId: string) {
  const couponId = rewards.referral?.couponId;
  if (!couponId || !(await isEnabled('referrals', { userId: `org:${orgId}`, orgId })))
    return undefined;
  const [o] = await db
    .select({ by: organization.referredBy })
    .from(organization)
    .where(eq(organization.id, orgId));
  if (!o?.by || o.by === 'dub') return undefined;
  const [r] = await db
    .select({ code: organization.referralCode })
    .from(organization)
    .where(eq(organization.id, o.by));
  return r?.code ? { couponId, promotionCode: r.code, referrerOrgId: o.by } : undefined;
}

/** Compare customer ids and optional saved-card fingerprints only within the same provider. */
async function samePayer(e: BillingEvent, referrerOrgId: string) {
  if (!e.customerId) return false;
  const [sub] = await withOrg(db, referrerOrgId, (tx) => tx.select().from(subscriptions));
  if (!sub?.customerId || sub.provider !== e.provider || sub.contour !== e.contour) return false;
  if (sub.customerId === e.customerId) return true;
  try {
    const p = providerOf(sub);
    if (!p.cardFingerprints) return false;
    const theirs = new Set(await p.cardFingerprints(sub.customerId));
    return (await p.cardFingerprints(e.customerId)).some((f) => theirs.has(f));
  } catch (err) {
    if (err instanceof ProviderNotConfigured) return false;
    throw err;
  }
}

/** Serialize racing invoices and packs. Only the original event can retry either workflow,
 * even after Temporal forgets a terminated or ineligible run. */
async function firstPurchase(e: BillingEvent) {
  return withOrg(db, e.orgId, async (tx) => {
    await tx
      .select({ id: organization.id })
      .from(organization)
      .where(eq(organization.id, e.orgId))
      .for('update');
    const action = 'billing.referral.converted';
    const target = `${e.provider}:${e.eventId}`;
    const [prior] = await tx
      .select({ target: auditLog.target })
      .from(auditLog)
      .where(eq(auditLog.action, action))
      .limit(1);
    if (prior) return prior.target === target;
    await tx.insert(auditLog).values({ orgId: e.orgId, actorId: 'billing', action, target });
    return true;
  });
}

/** Verified payments only. Attribution belongs to the org, independent of checkout metadata. */
export async function onReferralEvent(e: BillingEvent) {
  const paid = e.type === 'payment.succeeded' && (e.amount ?? 0) > 0;
  // A credits.purchased event already certifies a paid pack, even without an invoice amount.
  const pack = e.type === 'credits.purchased' && (e.amount === undefined || e.amount > 0);
  if (!paid && !pack && e.type !== 'referral.voided') return;
  const ctx = { userId: `org:${e.orgId}`, orgId: e.orgId };
  try {
    const [org] = await db
      .select({ by: organization.referredBy })
      .from(organization)
      .where(eq(organization.id, e.orgId));
    const by = org?.by;
    if (!by || by === e.orgId) return;
    if (e.type === 'referral.voided') {
      if (by === 'dub') return;
      // A refund still stops a pending reward after the flag is turned off.
      const id = rewardWorkflowId({ orgId: by, ruleId: 'referral', subject: e.orgId });
      await (await temporal()).workflow
        .getHandle(id)
        .terminate('referral voided: refund or dispute')
        .catch((err) => {
          if (!(err instanceof WorkflowNotFoundError)) throw err;
        });
      return;
    }
    if (!(await isEnabled('referrals', ctx))) return;
    if (by === 'dub') {
      if (e.amount && e.currency) {
        await dub()?.trackSale({
          orgId: e.orgId,
          amount: e.amount,
          currency: e.currency,
          invoiceId: e.invoiceId ?? e.eventId,
          provider: e.provider,
        });
      }
      return;
    }
    if (!(await firstPurchase(e)) || (await samePayer(e, by))) return;
    const trigger = { subject: e.orgId, userId: ctx.userId };
    await Promise.all([
      triggerRewards('referral.welcome', { ...trigger, orgId: e.orgId }),
      triggerRewards('referral.converted', { ...trigger, orgId: by }),
    ]);
  } catch (err) {
    Sentry.captureException(err);
  }
}
