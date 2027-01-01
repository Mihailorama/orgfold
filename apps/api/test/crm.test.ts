import { execFile } from 'node:child_process';
import { createHash, createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { promisify } from 'node:util';
import { WorkflowNotFoundError } from '@temporalio/client';
import { sql } from 'drizzle-orm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.ts';
import { auth } from '../src/auth.ts';
import { db, pool } from '../src/db.ts';
import { allowedOrigins, env } from '../src/env.ts';
import { ensureBucket, getJson, putJson } from '../src/s3.ts';
import { closeTemporal, crmWorkflowId, startCrmSync, temporal } from '../src/temporal.ts';
import { historyText } from './history.ts';
import { signUp } from './sign-in.ts';

// CRM sync starts (docs/crm.md): the API verifies the webhook and starts CrmSyncWorkflow with ids
// only (a booking's attendee goes to S3); the worker's side is services/worker-py/tests/test_crm.py.
const app = await buildApp();
const secrets = {
  BOOKING_WEBHOOK_SECRET: 'test-calcom-secret',
  POSTHOG_WEBHOOK_SECRET: 'test-posthog-secret',
  CHATWOOT_WEBHOOK_SECRET: 'test-chatwoot-secret',
  TAWK_CHAT_URL: 'https://tawk.to/chat/fixtureProperty/default',
  TAWK_WEBHOOK_SECRET: 'test-tawk-secret-for-fixtures',
};
beforeAll(async () => {
  Object.assign(env, secrets);
  await ensureBucket();
});
afterAll(async () => {
  Object.assign(env, Object.fromEntries(Object.keys(secrets).map((k) => [k, undefined])));
  await app.close();
  await closeTemporal();
  await pool.end();
});

const ip = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;
const hex = (key: string, data: string) => createHmac('sha256', key).update(data).digest('hex');
const post = (url: string, body: string, headers: Record<string, string>) =>
  app.inject({
    method: 'POST',
    url,
    remoteAddress: ip(),
    headers: { 'content-type': 'application/json', ...headers },
    payload: body,
  });
/** Type, decoded input and decoded history of the workflow, then terminates it. */
async function started(eventId: string) {
  const handle = (await temporal()).workflow.getHandle(crmWorkflowId(eventId));
  const run = await handle.describe();
  const first = (await handle.fetchHistory()).events?.[0];
  const data = first?.workflowExecutionStartedEventAttributes?.input?.payloads?.[0]?.data;
  const history = await historyText(handle);
  await handle.terminate('test cleanup');
  return { type: run.type, input: Buffer.from(data ?? []).toString('utf8'), history };
}
const notStarted = async (eventId: string) =>
  expect(
    (await temporal()).workflow.getHandle(crmWorkflowId(eventId)).describe(),
  ).rejects.toBeInstanceOf(WorkflowNotFoundError);

describe('booking webhook (Cal.diy / Cal.com) -> CRM', () => {
  const booking = (trigger: string, uid = randomUUID()) => ({
    triggerEvent: trigger,
    createdAt: '2026-11-07T10:00:00Z',
    payload: {
      uid,
      title: 'Demo between Acme and Grace',
      startTime: '2026-11-10T10:00:00Z',
      endTime: '2026-11-10T10:30:00Z',
      attendees: [{ email: 'grace@example.com', name: 'Grace Hopper', timeZone: 'UTC' }],
      organizer: { email: 'sales@example.com', name: 'Sales' },
      responses: { notes: 'free text the CRM does not need' },
    },
  });
  const calcom = (event: object, secret = secrets.BOOKING_WEBHOOK_SECRET) => {
    const body = JSON.stringify(event);
    return post('/api/hooks/calcom', body, { 'x-cal-signature-256': hex(secret, body) });
  };

  it('checks the signature over the raw body and needs the secret set', async () => {
    expect((await calcom(booking('BOOKING_CREATED'), 'wrong')).statusCode).toBe(401);
    const body = JSON.stringify(booking('BOOKING_CREATED'));
    const forged = await post('/api/hooks/calcom', body.replace('Grace', 'Mallory'), {
      'x-cal-signature-256': hex(secrets.BOOKING_WEBHOOK_SECRET, body),
    });
    expect(forged.statusCode).toBe(401);
    const unsigned = await post('/api/hooks/calcom', body, {
      'x-cal-signature-256': 'no-secret-provided', // what Cal.com sends without a secret
    });
    expect(unsigned.statusCode).toBe(401);
    env.BOOKING_WEBHOOK_SECRET = undefined;
    try {
      expect((await calcom(booking('BOOKING_CREATED'))).statusCode).toBe(401);
    } finally {
      env.BOOKING_WEBHOOK_SECRET = secrets.BOOKING_WEBHOOK_SECRET;
    }
  });

  it('starts one workflow per booking change; other triggers are ignored', async () => {
    expect((await calcom({ triggerEvent: 'PING', payload: {} })).json()).toEqual({
      action: 'ignored',
    });
    expect((await calcom(booking('MEETING_ENDED'))).json()).toEqual({ action: 'ignored' });
    for (const trigger of ['BOOKING_CREATED', 'BOOKING_RESCHEDULED', 'BOOKING_CANCELLED']) {
      const event = booking(trigger);
      expect((await calcom(event)).json()).toEqual({ action: 'started' });
      expect((await calcom(event)).json()).toEqual({ action: 'duplicate' }); // redelivery
      const eventId = `cal:${trigger}:${event.payload.uid}:2026-11-10T10:00:00Z`;
      const run = await started(eventId);
      expect(run.type).toBe('CrmSyncWorkflow');
      // Ids only in Temporal (decoded history): the attendee waits in S3 for the worker.
      const input = JSON.parse(run.input);
      expect(Object.keys(input).sort()).toEqual(['bookingKey', 'eventId', 'kind']);
      expect(run.history).toContain(input.bookingKey);
      for (const text of ['grace@example.com', 'Grace Hopper', 'Demo between', 'free text']) {
        expect(run.history).not.toContain(text);
      }
      expect(await getJson(env.S3_BUCKET, input.bookingKey)).toEqual({
        trigger,
        uid: event.payload.uid,
        title: 'Demo between Acme and Grace',
        startTime: '2026-11-10T10:00:00Z',
        attendeeEmail: 'grace@example.com',
        attendeeName: 'Grace Hopper',
        rescheduleUid: '',
      }); // only what the note needs: no free-text answers
    }
  });
});

describe('tawk.to visitor chat -> CRM', () => {
  it('verifies the live hook without sending a visitor-started chat', async () => {
    const address = await app.listen({ host: '127.0.0.1', port: 0 });
    const source = readFileSync(new URL('../src/tawk-selfcheck.ts', import.meta.url), 'utf8');
    const run = (secret: string) => {
      const result = promisify(execFile)(process.execPath, ['--input-type=module-typescript'], {
        env: { ...process.env, PORT: new URL(address).port, TAWK_WEBHOOK_SECRET: secret },
      });
      result.child.stdin!.end(source);
      return result;
    };
    await expect(run(secrets.TAWK_WEBHOOK_SECRET)).resolves.toMatchObject({
      stdout: 'tawk.to webhook accepts signed probes and rejects invalid signatures\n',
    });
    await expect(run('stale-test-secret')).rejects.toMatchObject({
      code: 1,
      stderr: 'tawk.to webhook signature check failed\n',
    });
  });

  it('checks signature and property, queues only new visitor chats and keeps text out of storage', async () => {
    const now = new Date();
    const beforeMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - 1;
    const event = {
      event: 'chat:start',
      chatId: randomUUID(),
      time: new Date(beforeMidnight).toISOString(),
      property: { id: 'fixtureProperty' },
      visitor: { email: 'visitor@example.com', name: 'Private Visitor' },
      message: { sender: { type: 'visitor' }, text: 'Private chat message' },
    };
    const send = (value: object, id = 'first', key = secrets.TAWK_WEBHOOK_SECRET) => {
      const body = JSON.stringify(value);
      const signature = createHmac('sha1', key).update(body).digest('hex');
      return post('/api/hooks/tawk', body, {
        'x-tawk-signature': signature,
        'x-hook-event-id': id,
      });
    };
    expect((await send(event, 'first', 'wrong')).statusCode).toBe(401);
    for (const value of [
      { ...event, property: { id: 'otherProperty' } },
      { ...event, event: 'chat:transcript' },
      { ...event, message: { sender: { type: 'agent' } } },
      { ...event, time: '2020-01-01T00:00:00.000Z' },
    ])
      expect((await send(value)).json()).toEqual({ action: 'ignored' });
    const otherProperty = createHash('sha256')
      .update(`otherProperty:${event.chatId}`)
      .digest('hex');
    await notStarted(`tawk:${otherProperty}`);
    expect(
      await getJson(env.S3_BUCKET, `crm-support/${event.time.slice(0, 10)}/${otherProperty}.json`),
    ).toBeNull();
    const deliveries = await Promise.all([send(event), send(event, 'concurrent-unsigned-id')]);
    expect(deliveries.map((res) => res.json().action).sort()).toEqual(['duplicate', 'started']);
    const hash = createHash('sha256').update(`fixtureProperty:${event.chatId}`).digest('hex');
    const run = await started(`tawk:${hash}`);
    expect(run.type).toBe('CrmSyncWorkflow');
    for (const text of ['visitor@example.com', 'Private Visitor', 'Private chat message']) {
      expect(run.history).not.toContain(text);
    }
    const input = JSON.parse(run.input);
    expect(input.kind).toBe('tawk.chat');
    expect(input.supportKey).toBe(`crm-support/${event.time.slice(0, 10)}/${hash}.json`);
    expect(await getJson(env.S3_BUCKET, input.supportKey)).toEqual({
      email: 'visitor@example.com',
    });
    await putJson(input.supportKey, {}); // the worker's marker after the CRM note is durable
    expect((await send(event, 'different-unsigned-id')).json()).toEqual({ action: 'duplicate' });
    await putJson(input.supportKey, { email: 'visitor@example.com' }, { once: true });
    expect(await getJson(env.S3_BUCKET, input.supportKey)).toEqual({});

    const legacy = { ...event, chatId: randomUUID() };
    const legacyHash = createHash('sha256')
      .update(`fixtureProperty:${legacy.chatId}`)
      .digest('hex');
    const legacyId = `tawk:${legacyHash}`;
    const legacyKey = `crm-support/${legacy.time.slice(0, 10)}/${legacyHash}.json`;
    let replay: ReturnType<typeof send> | undefined;
    await db.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended(${legacyId}, 0))`);
      replay = send(legacy);
      await expect
        .poll(async () => {
          const { rows } = await tx.execute<{ blocked: boolean }>(sql`
          select exists (
            select 1 from pg_locks held
            join pg_locks waiting using (locktype, database, classid, objid, objsubid)
            where held.locktype = 'advisory' and held.pid = pg_backend_pid() and not waiting.granted
          ) as blocked
        `);
          return rows[0]?.blocked;
        })
        .toBe(true);
      await startCrmSync({ eventId: legacyId, kind: 'tawk.chat', supportKey: legacyKey });
      await started(legacyId); // old deliveries could close without a receipt in S3
    });
    expect((await replay!).json()).toEqual({ action: 'duplicate' });
    expect(await getJson(env.S3_BUCKET, legacyKey)).toBeNull();
  });

  it('does not restart an explicitly terminated tawk delivery', async () => {
    const event = {
      event: 'chat:start',
      chatId: randomUUID(),
      time: new Date().toISOString(),
      property: { id: 'fixtureProperty' },
      visitor: { email: 'original@example.com' },
      message: { sender: { type: 'visitor' } },
    };
    const send = (value: typeof event) => {
      const body = JSON.stringify(value);
      return post('/api/hooks/tawk', body, {
        'x-tawk-signature': createHmac('sha1', secrets.TAWK_WEBHOOK_SECRET)
          .update(body)
          .digest('hex'),
      });
    };
    const hash = createHash('sha256').update(`fixtureProperty:${event.chatId}`).digest('hex');
    const eventId = `tawk:${hash}`;
    const key = `crm-support/${event.time.slice(0, 10)}/${hash}.json`;
    const workflow = (await temporal()).workflow.getHandle(crmWorkflowId(eventId));

    expect((await send(event)).json()).toEqual({ action: 'started' });
    await workflow.terminate('fixture intentional stop');
    const replay = { ...event, visitor: { email: 'redelivery@example.com' } };
    const results = await Promise.all([send(replay), send(replay)]);
    expect(results.map((result) => result.json().action)).toEqual(['duplicate', 'duplicate']);
    expect((await workflow.describe()).status.name).toBe('TERMINATED');
    expect(await getJson(env.S3_BUCKET, key)).toEqual({ email: 'original@example.com' });
  });
});

describe('PostHog signal -> CRM', () => {
  const hook = (body: object, secret = secrets.POSTHOG_WEBHOOK_SECRET) =>
    post('/api/hooks/posthog', JSON.stringify(body), { 'x-webhook-secret': secret });

  it('starts one workflow per PostHog event and needs the shared secret', async () => {
    const event = { uuid: randomUUID(), event: 'project_created', distinct_id: 'user-1' };
    const body = { event, signal: 'ACTIVE_TEAM_FREE' };
    expect((await hook(body, 'wrong')).statusCode).toBe(401);
    expect((await hook({ event: { event: 'x' }, signal: 'ACTIVE_TEAM_FREE' })).json()).toEqual({
      action: 'ignored',
    });
    expect((await hook(body)).json()).toEqual({ action: 'started' });
    expect((await hook(body)).json()).toEqual({ action: 'duplicate' });
    expect((await started(`posthog:${event.uuid}`)).type).toBe('CrmSyncWorkflow');
  });
});

describe('Chatwoot conversation -> CRM', () => {
  it('starts one workflow per new conversation', async () => {
    const id = Math.floor(Math.random() * 1e9);
    const body = JSON.stringify({ event: 'conversation_created', id, account: { id: 1 } });
    const ts = String(Math.floor(Date.now() / 1000));
    const send = () =>
      post('/api/hooks/chatwoot', body, {
        'x-chatwoot-signature': `sha256=${hex(secrets.CHATWOOT_WEBHOOK_SECRET, `${ts}.${body}`)}`,
        'x-chatwoot-timestamp': ts,
      });
    expect((await send()).json()).toEqual({ action: 'started' });
    expect((await send()).json()).toEqual({ action: 'duplicate' });
    const legacy = `chatwoot:1:${id}`;
    const original = 'https://first.example.com';
    const next = 'https://second.example.com';
    const before = {
      CHATWOOT_PUBLIC_URL: env.CHATWOOT_PUBLIC_URL,
      CHATWOOT_LEGACY_ORIGIN: env.CHATWOOT_LEGACY_ORIGIN,
      CHATWOOT_INSTALL_ORIGINS: env.CHATWOOT_INSTALL_ORIGINS,
      STACK_MODES: env.STACK_MODES,
    };
    try {
      // The unscoped workflow is still running during a manual or setup-driven upgrade.
      env.CHATWOOT_PUBLIC_URL = original;
      env.CHATWOOT_LEGACY_ORIGIN = undefined;
      expect((await send()).json()).toEqual({ action: 'duplicate' });
      env.CHATWOOT_LEGACY_ORIGIN = original;
      expect((await send()).json()).toEqual({ action: 'duplicate' });
      env.CHATWOOT_PUBLIC_URL = next;
      expect((await send()).json()).toEqual({ action: 'started' });
      env.CHATWOOT_PUBLIC_URL = 'https://SECOND.example.com:443/';
      expect((await send()).json()).toEqual({ action: 'duplicate' });
      const deskId = createHash('sha256').update(next).digest('hex');
      const eventId = `${legacy}-${deskId}`;
      const scoped = await started(eventId);
      expect(JSON.parse(scoped.input)).toMatchObject({ deskId, eventId });
      env.STACK_MODES = 'support:install';
      env.CHATWOOT_PUBLIC_URL = 'https://renamed.example.com';
      env.CHATWOOT_INSTALL_ORIGINS = [original, env.CHATWOOT_PUBLIC_URL];
      expect((await send()).json()).toEqual({ action: 'duplicate' });
    } finally {
      Object.assign(env, before);
      expect((await started(legacy)).type).toBe('CrmSyncWorkflow');
    }
  });
});

describe('verified sign-up and new organization -> CRM', () => {
  it('syncs the person only once the email is verified, the company on create', async () => {
    // An unverified account (an SSO user the IdP does not vouch for): not proven, so it must not
    // match a CRM person yet. It verifies with an email-verification code.
    const email = `${randomUUID()}@example.com`;
    const { internalAdapter } = await auth.$context;
    const { id: userId } = await internalAdapter.createUser(
      { email, name: 'T' },
      { method: 'oauth' },
    );
    await notStarted(`user:${userId}`);
    const otp = await auth.api.createVerificationOTP({
      body: { email, type: 'email-verification' },
    });
    const verified = await app.inject({
      method: 'POST',
      url: '/api/auth/email-otp/verify-email',
      remoteAddress: ip(),
      headers: { origin: allowedOrigins[0]! },
      payload: { email, otp },
    });
    expect(verified.statusCode, verified.body).toBe(200);
    expect(verified.json().token).toBeNull(); // verifying is not signing in (no 2FA skip)
    const run = await started(`user:${userId}`);
    expect(run.type).toBe('CrmSyncWorkflow');
    expect(JSON.parse(run.input)).toEqual({
      kind: 'user.created',
      eventId: `user:${userId}`,
      userId,
    }); // ids only
    expect(run.history).not.toContain(email);

    // A code sign-up is verified from the start: synced at once.
    const signedUp = await signUp(app);
    expect((await started(`user:${signedUp.id}`)).type).toBe('CrmSyncWorkflow');

    const org = await auth.api.createOrganization({
      body: { name: 'Acme', slug: randomUUID(), userId },
    });
    expect((await started(`org:${org!.id}`)).type).toBe('CrmSyncWorkflow');
  });
});
