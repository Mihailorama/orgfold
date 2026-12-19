import { createHash, createHmac } from 'node:crypto';
import { sql } from 'drizzle-orm';
import type { FastifyPluginAsyncZod } from 'fastify-type-provider-zod';
import { z } from 'zod';
import { db } from '../db.ts';
import { env } from '../env.ts';
import { getJson, putJson } from '../s3.ts';
import { crmExecutionStatus, startCrmSync } from '../temporal.ts';
import { header, hmacHex, hookResponses, keepRawJson, sameString } from './support.ts';

/**
 * Booking webhooks (docs/crm.md, ADR 0026): a self-hosted Cal.diy (or Cal.com Cloud) posts here,
 * the worker writes an activity on the person in the CRM. Nothing is stored in our database.
 */

/** The prefix of booking payloads in S3_BUCKET; the worker deletes each after use, the daily
 * privacy retention whatever is left (worker/privacy.py, `purge_booking_payloads`). */
export const BOOKING_PREFIX = 'crm-bookings/';
const SUPPORT_PREFIX = 'crm-support/';

/**
 * Cal.diy and Cal.com: `X-Cal-Signature-256: hex(HMAC-SHA256(secret, raw body))`, no prefix, no
 * timestamp (cal.diy packages/features/webhooks/lib/sendPayload.ts, `createWebhookSignature`).
 */
export const bookingSigned = (raw: Buffer, signature: string) =>
  Boolean(env.BOOKING_WEBHOOK_SECRET) &&
  sameString(signature, hmacHex(env.BOOKING_WEBHOOK_SECRET!, raw));

const TRIGGERS = ['BOOKING_CREATED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED'] as const;
const CalcomEvent = z.object({
  triggerEvent: z.string(),
  payload: z
    .object({
      uid: z.string().max(100).optional(),
      title: z.string().optional(),
      startTime: z.string().max(40).optional(),
      rescheduleUid: z.string().max(100).nullish(),
      attendees: z
        .array(z.object({ email: z.string().max(320), name: z.string().optional() }))
        .default([]),
    })
    .default({ attendees: [] }),
});
const TawkEvent = z.object({
  event: z.string(),
  chatId: z.string().max(100).optional(),
  time: z.string().max(40).optional(),
  visitor: z.object({ email: z.string().max(320).optional() }).optional(),
  property: z.object({ id: z.string().max(100) }).optional(),
  message: z.object({ sender: z.object({ type: z.string() }).optional() }).optional(),
});
const StoredTawkLead = z.object({ email: z.email() });

/** POST /api/hooks/calcom. Encapsulated for its raw-body JSON parser. */
export const crmHookRoutes: FastifyPluginAsyncZod = async (app) => {
  const raw = keepRawJson(app);
  app.post(
    '/calcom',
    {
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
      schema: { hide: true, body: CalcomEvent, response: hookResponses },
    },
    async (req, reply) => {
      if (!bookingSigned(raw(req), header(req.headers['x-cal-signature-256']))) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      const { triggerEvent, payload: p } = req.body;
      const trigger = TRIGGERS.find((t) => t === triggerEvent);
      const attendee = p.attendees[0];
      if (!trigger || !p.uid || !p.startTime || !attendee) return { action: 'ignored' as const };
      // No delivery id from Cal.com: trigger + booking + start time identify one change, and the
      // workflow id makes a redelivery a no-op.
      const eventId = `cal:${trigger}:${p.uid}:${p.startTime}`;
      // Attendee details never go into Temporal (ids only): the worker reads them from S3. The
      // day in the key lets retention drop leftovers without listing object dates.
      const day = new Date().toISOString().slice(0, 10);
      const bookingKey = `${BOOKING_PREFIX}${day}/${createHash('sha256').update(eventId).digest('hex')}.json`;
      await putJson(bookingKey, {
        trigger,
        uid: p.uid,
        title: (p.title ?? '').slice(0, 200),
        startTime: p.startTime,
        attendeeEmail: attendee.email,
        attendeeName: (attendee.name ?? '').slice(0, 200),
        rescheduleUid: p.rescheduleUid ?? '',
      });
      const started = await startCrmSync({ kind: 'booking', eventId, bookingKey });
      req.log.info({ trigger, started }, 'calcom hook -> crm sync');
      return { action: started ? ('started' as const) : ('duplicate' as const) };
    },
  );
  // ORGFOLD-99. tawk.to signs the raw body; the separately supplied delivery header is unsigned.
  app.post(
    '/tawk',
    {
      config: { rateLimit: { max: 120, timeWindow: '1 minute' } },
      schema: { hide: true, body: TawkEvent, response: hookResponses },
    },
    async (req, reply) => {
      const { TAWK_CHAT_URL: link, TAWK_WEBHOOK_SECRET: secret } = env;
      if (!link || !secret) return reply.code(401).send({ error: 'unauthorized' });
      const signature = createHmac('sha1', secret).update(raw(req)).digest('hex');
      if (!sameString(header(req.headers['x-tawk-signature']), signature)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      const e = req.body;
      const eventTime = Date.parse(e.time ?? '');
      const ageMs = Date.now() - eventTime;
      const email = z.email().safeParse(e.visitor?.email?.trim());
      if (
        e.event !== 'chat:start' ||
        e.message?.sender?.type !== 'visitor' ||
        !e.chatId ||
        e.property?.id !== new URL(link).pathname.split('/')[2] ||
        !email.success ||
        !Number.isFinite(ageMs) ||
        ageMs < -300_000 ||
        ageMs > 86_400_000
      )
        return { action: 'ignored' as const };
      const hash = createHash('sha256').update(`${e.property!.id}:${e.chatId}`).digest('hex');
      const eventId = `tawk:${hash}`;
      const day = new Date(eventTime).toISOString().slice(0, 10);
      const supportKey = `${SUPPORT_PREFIX}${day}/${hash}.json`;
      return db.transaction(async (tx) => {
        // Old workers deleted the payload. Serialize duplicate staging across API replicas.
        await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${eventId}, 0))`);
        const delivery = await crmExecutionStatus(eventId);
        if (delivery) {
          // Retry only the retained original. A cleared or expired payload stays cleared.
          if (
            delivery !== 'FAILED' ||
            !StoredTawkLead.safeParse(await getJson(env.S3_BUCKET, supportKey)).success
          ) {
            return { action: 'duplicate' as const };
          }
        } else {
          await putJson(supportKey, { email: email.data }, { once: true });
        }
        const started = await startCrmSync({ kind: 'tawk.chat', eventId, supportKey });
        return { action: started ? ('started' as const) : ('duplicate' as const) };
      });
    },
  );
};
