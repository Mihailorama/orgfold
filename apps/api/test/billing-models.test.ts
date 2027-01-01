// Pricing models (docs/billing.md "Pricing models") on test/fixtures/plans.json: config shape,
// entitlements per model, Stripe line items (stripe-mock), and the manual contract provider.
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { aiCalls, auditLog, organization, subscriptions, usageCounters, withOrg } from '@app/db';
import { eq } from 'drizzle-orm';
import * as OTPAuth from 'otpauth';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// Plans and the operator list are read once at import: set them before the app loads.
const examples = new URL('fixtures/plans.json', import.meta.url);
process.env.PLANS_FILE = fileURLToPath(examples);
const opEmail = `op-${randomUUID()}@example.com`;
process.env.OPERATOR_EMAILS = opEmail;
const { buildApp } = await import('../src/app.ts');
const { signUp: codeSignUp } = await import('./sign-in.ts');
const { db, pool } = await import('../src/db.ts');
const { allowedOrigins, env } = await import('../src/env.ts');
const { closeTemporal, temporal } = await import('../src/temporal.ts');
const { parsePlans, plans } = await import('../src/billing/plans.ts');
const { entitlementsOf } = await import('../src/billing/entitlements.ts');
const { lineItems, stripeProvider } = await import('../src/billing/stripe.ts');
const { fromMinor, minorUnits, toMinor } = await import('../src/billing/money.ts');
const { default: Stripe } = await import('stripe');

const app = await buildApp();
const origin = allowedOrigins[0]!;
const ip = () => `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;
type User = { id: string; cookie: string };

const call = (u: User, method: 'GET' | 'POST' | 'PUT' | 'PATCH', url: string, payload?: object) =>
  app.inject({
    method,
    url,
    remoteAddress: ip(),
    headers: { origin, cookie: u.cookie },
    ...(payload && { payload }),
  });
const signUp = (email?: string): Promise<User> => codeSignUp(app, email);
async function ownerWithOrg() {
  const owner = await signUp();
  const res = await call(owner, 'POST', '/api/auth/organization/create', {
    name: 'Org',
    slug: randomUUID(),
  });
  return { owner, org: res.json().id as string };
}

const started: string[] = [];
let op: User;
beforeAll(async () => {
  op = await signUp(opEmail);
  const { totpURI } = (await call(op, 'POST', '/api/auth/two-factor/enable', {})).json();
  const code = (OTPAuth.URI.parse(totpURI) as OTPAuth.TOTP).generate();
  const verified = await call(op, 'POST', '/api/auth/two-factor/verify-totp', { code });
  const jar = new Map(op.cookie.split('; ').map((c) => c.split('=', 2) as [string, string]));
  for (const c of verified.cookies) jar.set(c.name, c.value); // the session is re-issued
  op.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
}, 20_000);
afterAll(async () => {
  for (const id of started) {
    await (await temporal()).workflow
      .getHandle(id)
      .terminate('test cleanup')
      .catch(() => {});
  }
  await app.close();
  await closeTemporal();
  await pool.end();
});

describe('price models in config', () => {
  const doc = JSON.parse(readFileSync(examples, 'utf8'));
  const withPrice = (price: unknown) =>
    JSON.stringify({
      ...doc,
      plans: { ...doc.plans, x: { ...doc.plans.starter, prices: { USD: price } } },
    });

  it('parses every model; a price without `model` is flat (the shipped plans.json)', () => {
    expect(plans.plans.growth!.prices.USD!.map((c) => c.model)).toEqual(['flat', 'metered']);
    const legacy = { amount: '1.00', interval: 'month', providerPriceId: 'price_1' };
    expect(parsePlans(withPrice(legacy)).plans.x!.prices.USD).toEqual([
      { model: 'flat', ...legacy },
    ]);
  });

  it('amounts follow the currency minor unit (JPY 0, USD 2, KWD 3 decimals)', () => {
    const at = (currency: string, amount: string) =>
      JSON.stringify({
        ...doc,
        plans: {
          ...doc.plans,
          x: {
            ...doc.plans.starter,
            prices: { [currency]: { ...doc.plans.starter.prices.USD, amount } },
          },
        },
      });
    expect(() => parsePlans(at('JPY', '3000'))).not.toThrow();
    expect(() => parsePlans(at('JPY', '30.00'))).toThrow(/JPY amounts have 0 decimals/);
    expect(() => parsePlans(at('KWD', '9.500'))).not.toThrow();
    expect(() => parsePlans(at('USD', '9.5'))).toThrow(/USD amounts have 2 decimals/);
  });

  it('converts amounts to and from minor units per currency', () => {
    expect([minorUnits('USD'), minorUnits('jpy'), minorUnits('KWD')]).toEqual([2, 0, 3]);
    expect([toMinor('29.00', 'USD'), toMinor('3000', 'JPY'), toMinor('9.500', 'KWD')]).toEqual([
      2900, 3000, 9500,
    ]);
    expect([fromMinor(2900, 'USD'), fromMinor(3000, 'JPY'), fromMinor(9500, 'KWD')]).toEqual([
      29, 3000, 9.5,
    ]);
  });

  it('refuses shapes a provider cannot sell', () => {
    const flat = doc.plans.starter.prices.USD;
    const contract = doc.plans.enterprise.prices.USD;
    const pack = doc.plans.prepaid.prices.USD[1];
    expect(() => parsePlans(withPrice([flat, flat]))).toThrow(/at most one flat or per_seat/);
    expect(() => parsePlans(withPrice([flat, contract]))).toThrow(/contract price stands alone/);
    expect(() => parsePlans(withPrice({ ...flat, model: 'per_seat' }))).not.toThrow();
    expect(() => parsePlans(withPrice({ ...flat, model: 'barter' }))).toThrow();
    expect(() => parsePlans(withPrice([flat, pack]))).toThrow(/need a metered component/);
  });
});

describe('entitlements and line items per model', () => {
  const sub = (planId: string, over: object = {}) => ({
    orgId: 'o',
    planId,
    status: 'active' as const,
    contour: 'en',
    provider: 'stripe',
    currency: 'USD',
    customerId: null,
    providerSubscriptionId: null,
    currentPeriodStart: new Date(Date.now() - 86_400_000),
    currentPeriodEnd: new Date(Date.now() + 86_400_000),
    cancelAtPeriodEnd: false,
    llmSpendLimits: null,
    lastEventAt: null,
    updatedAt: new Date(),
    seats: 7,
    contractRef: null,
    usageReportedUntil: null,
    ...over,
  });

  it('per seat: the purchased quantity is the seat limit, an operator override wins', () => {
    expect(entitlementsOf(sub('team'))).toMatchObject({
      models: ['per_seat'],
      limits: { seats: 7 },
    });
    expect(entitlementsOf(sub('team'), new Date(), { seats: 9 }).limits.seats).toBe(9);
    expect(entitlementsOf(sub('starter')).limits.seats).toBe(5); // flat: the plan's limit
    expect(entitlementsOf(null).models).toEqual([]);
  });

  it('Stripe line items: metered without quantity, per seat with the members', () => {
    expect(lineItems(plans.plans.growth!.prices.USD!, 3)).toEqual([
      { price: 'price_example_growth_base_usd', quantity: 1 },
      { price: 'price_example_growth_api_usd' },
    ]);
    expect(lineItems(plans.plans.team!.prices.USD!, 4)).toEqual([
      { price: 'price_example_team_seat_usd', quantity: 4 },
    ]);
  });
});

describe('checkout per model (stripe-mock)', () => {
  it('sells flat, per-seat, metered and hybrid plans; contracts go through sales', async () => {
    const { owner } = await ownerWithOrg();
    const billing = (await call(owner, 'GET', '/api/billing')).json();
    const sold = Object.fromEntries(
      billing.plans.map((p: { id: string; checkout: boolean }) => [p.id, p.checkout]),
    );
    expect(sold).toMatchObject({
      free: false,
      starter: true,
      team: true,
      payg: true,
      growth: true,
      prepaid: true, // the metered part; packs are bought on top
      enterprise: false,
      'enterprise-invoiced': false,
    });
    for (const planId of ['starter', 'team', 'payg', 'growth', 'prepaid']) {
      const res = await call(owner, 'POST', '/api/billing/checkout', { planId });
      expect(res.statusCode, `${planId}: ${res.body}`).toBe(200);
    }
    const contract = await call(owner, 'POST', '/api/billing/checkout', { planId: 'enterprise' });
    expect(contract.statusCode).toBe(400);
    const invoiced = await call(owner, 'POST', '/api/billing/checkout', {
      planId: 'enterprise-invoiced',
    });
    expect(invoiced.statusCode).toBe(400);
  });
});

describe('contracts (operator console)', () => {
  const put = (orgId: string, body: object) =>
    call(op, 'PUT', `/api/admin/orgs/${orgId}/contract`, { reason: 'signed order form', ...body });
  const start = new Date();
  const end = new Date(Date.now() + 365 * 86_400_000);

  it('manual: sets plan, period and reference, audited, with a timer to the period end', async () => {
    const { owner, org } = await ownerWithOrg();
    const contract = {
      planId: 'enterprise',
      currency: 'USD',
      contractRef: 'PO-4711',
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
    };
    expect((await put(org, { ...contract, planId: 'starter' })).statusCode).toBe(400);
    expect((await put(org, { ...contract, periodEnd: undefined })).statusCode).toBe(400);
    expect((await put(org, { ...contract, periodEnd: start.toISOString() })).statusCode).toBe(400);
    const past = {
      periodStart: new Date(Date.now() - 2 * 86_400_000),
      periodEnd: new Date(Date.now() - 60_000),
    };
    const backDated = await put(org, {
      ...contract,
      periodStart: past.periodStart.toISOString(),
      periodEnd: past.periodEnd.toISOString(),
    });
    expect(backDated.statusCode).toBe(400); // its timer could never fire
    const asOwner = { ...contract, reason: 'not an operator' };
    expect((await call(owner, 'PUT', `/api/admin/orgs/${org}/contract`, asOwner)).statusCode).toBe(
      403,
    );
    const res = await put(org, contract);
    expect(res.statusCode, res.body).toBe(204);
    const workflowId = `billing-contract-${org}-${end.getTime()}`;
    started.push(workflowId);
    expect((await (await temporal()).workflow.getHandle(workflowId).describe()).type).toBe(
      'ContractPeriodWorkflow',
    );

    const billing = (await call(owner, 'GET', '/api/billing')).json();
    expect(billing).toMatchObject({ planId: 'enterprise', provider: 'manual', status: 'active' });
    expect(billing.usage.seats.limit).toBe(100);
    const [row] = await withOrg(db, org, (tx) => tx.select().from(subscriptions));
    expect(row).toMatchObject({
      provider: 'manual',
      contractRef: 'PO-4711',
      currentPeriodEnd: end,
    });
    const audit = await withOrg(db, org, (tx) =>
      tx.select().from(auditLog).where(eq(auditLog.action, 'operator.contract.set')),
    );
    expect(audit).toMatchObject([
      {
        actorId: op.id,
        reason: 'signed order form',
        target: `enterprise PO-4711 until ${end.toISOString()}`,
      },
    ]);
    // Nothing self-serve on a contract: no portal, no cancel button, no checkout.
    expect((await call(owner, 'POST', '/api/billing/portal')).statusCode).toBe(404);
    expect((await call(owner, 'POST', '/api/billing/cancel')).statusCode).toBe(409);
    const detail = (await call(op, 'GET', `/api/admin/orgs/${org}`)).json();
    expect(detail.subscription).toMatchObject({ contractRef: 'PO-4711', dashboardUrl: null });
    expect(detail.contractPlans.map((p: { id: string }) => p.id)).toEqual(['enterprise']);
  });

  it('only confirmed contract payments convert referrals', async () => {
    const { org } = await ownerWithOrg();
    const { org: referrer } = await ownerWithOrg();
    await db.update(organization).set({ referredBy: referrer }).where(eq(organization.id, org));
    const contract = {
      planId: 'enterprise',
      currency: 'USD',
      contractRef: 'PO-1',
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
    };
    const conversions = () =>
      withOrg(db, org, (tx) =>
        tx.select().from(auditLog).where(eq(auditLog.action, 'billing.referral.converted')),
      );
    env.FLAGS_ON.push('referrals', 'rewards');
    try {
      expect((await put(org, { ...contract, paidAmount: 1.001 })).statusCode).toBe(400);
      expect((await put(org, contract)).statusCode).toBe(204);
      started.push(`billing-contract-${org}-${end.getTime()}`);
      expect(await conversions()).toHaveLength(0);
      expect((await put(org, { ...contract, paidAmount: 12.5 })).statusCode).toBe(204);
      expect(await conversions()).toMatchObject([
        { target: `manual:contract-${org}-${end.getTime()}-paid` },
      ]);
    } finally {
      env.FLAGS_ON.splice(-2);
    }
  });

  it('only manual, and never next to an active provider subscription (no double billing)', async () => {
    const { org } = await ownerWithOrg();
    const contract = {
      currency: 'USD',
      contractRef: 'PO-1',
      periodStart: start.toISOString(),
      periodEnd: end.toISOString(),
    };
    // A Stripe-invoiced contract is created in the Stripe dashboard, not here.
    expect((await put(org, { ...contract, planId: 'enterprise-invoiced' })).statusCode).toBe(400);
    await withOrg(db, org, (tx) =>
      tx.insert(subscriptions).values({
        orgId: org,
        planId: 'starter',
        status: 'active',
        contour: 'en',
        provider: 'stripe',
        currency: 'USD',
        providerSubscriptionId: 'sub_1',
      }),
    );
    expect((await put(org, { ...contract, planId: 'enterprise' })).statusCode).toBe(409);
    const [row] = await withOrg(db, org, (tx) => tx.select().from(subscriptions));
    expect(row).toMatchObject({ provider: 'stripe', planId: 'starter' });
  });

  it('a send_invoice subscription made in the Stripe dashboard arrives through the webhook', async () => {
    const secret = 'whsec_local-dev-test';
    const provider = stripeProvider({
      contour: 'en',
      secretKey: 'sk_test_123',
      webhookSecret: secret,
    });
    const payload = JSON.stringify({
      id: 'evt_1',
      object: 'event',
      type: 'customer.subscription.created',
      created: 1_800_000_000,
      data: {
        object: {
          id: 'sub_1',
          object: 'subscription',
          status: 'active',
          currency: 'usd',
          customer: 'cus_1',
          cancel_at_period_end: false,
          collection_method: 'send_invoice',
          metadata: { orgId: 'org_1', contractRef: 'PO-9' },
          items: {
            data: [
              {
                price: { id: 'price_example_enterprise_year_usd' },
                quantity: 1,
                current_period_start: 1_800_000_000,
                current_period_end: 1_831_536_000,
              },
            ],
          },
        },
      },
    });
    const signature = await new Stripe('sk_test_123').webhooks.generateTestHeaderStringAsync({
      payload,
      secret,
    });
    const events = await provider.webhook({
      body: payload,
      headers: { 'stripe-signature': signature },
      ip: '',
    });
    expect(events).toMatchObject([
      {
        type: 'subscription.activated',
        orgId: 'org_1',
        planId: 'enterprise-invoiced',
        contractRef: 'PO-9',
      },
    ]);
  });
});

describe('usage-based billing (flag billing-usage)', () => {
  const withFlag = (on: boolean) => {
    env.FLAGS_ON.splice(0, env.FLAGS_ON.length, ...(on ? ['billing-usage'] : []));
  };
  afterAll(() => withFlag(false));
  const subscribe = (orgId: string, planId: string, llmSpendLimits?: Record<string, number>) =>
    withOrg(db, orgId, (tx) =>
      tx.insert(subscriptions).values({
        orgId,
        planId,
        status: 'active',
        contour: 'en',
        provider: 'stripe',
        currency: 'USD',
        customerId: 'cus_1',
        currentPeriodStart: new Date(Date.now() - 86_400_000),
        currentPeriodEnd: new Date(Date.now() + 86_400_000),
        llmSpendLimits,
      }),
    );

  it('counts API-key requests per org and hour, only while the flag is on', async () => {
    const { owner, org } = await ownerWithOrg();
    const created = await call(owner, 'POST', '/api/api-keys', {
      name: 'ci',
      scopes: ['projects:read'],
      expiresInDays: null,
    });
    const withKey = () =>
      app.inject({
        url: '/api/projects',
        remoteAddress: ip(),
        headers: { authorization: `Bearer ${created.json().key}` },
      });
    const counted = async () =>
      (await withOrg(db, org, (tx) => tx.select().from(usageCounters))).map((r) => r.count);
    withFlag(false);
    expect((await withKey()).statusCode).toBe(200);
    expect(await counted()).toEqual([]);
    withFlag(true);
    await withKey();
    await withKey();
    expect(await counted()).toEqual([2]);
    await call(owner, 'GET', '/api/projects'); // a session is not an API call
    expect(await counted()).toEqual([2]);
  });

  it('pay as you go: over the plan limit warns; the own cap, else llmSpendMax, blocks', async () => {
    const { owner, org } = await ownerWithOrg();
    await subscribe(org, 'payg');
    const spendMore = (cost: number) =>
      withOrg(db, org, (tx) =>
        tx.insert(aiCalls).values({
          orgId: org,
          purpose: 'project.summary',
          provider: 'anthropic',
          requestModel: 'm',
          promptTemplateId: 'p',
          promptTemplateVersion: '1',
          requestKey: 'k',
          contentExpiresAt: new Date(),
          cost,
          costCurrency: 'USD',
          latencyMs: 1,
          status: 'ok',
          contour: 'eu',
        }),
      );
    await spendMore(150);
    const level = async () => (await call(owner, 'GET', '/api/billing')).json().llmSpend[0].level;
    withFlag(false);
    expect(await level()).toBe('blocked'); // as before: the plan's limit (100) stops calls
    withFlag(true);
    expect(await level()).toBe('warning');
    expect((await call(owner, 'GET', '/api/billing')).json().payg).toBe(true);
    await call(owner, 'PATCH', '/api/billing/llm-limit', { currency: 'USD', amount: 120 });
    expect(await level()).toBe('blocked'); // the org's own cap
    // No own cap: the plan's llmSpendMax (5000) is the hard stop.
    await withOrg(db, org, (tx) => tx.update(subscriptions).set({ llmSpendLimits: null }));
    expect(await level()).toBe('warning');
    await spendMore(4850);
    expect(await level()).toBe('blocked');
  });
});

describe('prepaid credit packs (flag billing-credits)', () => {
  const withFlag = (on: boolean) => {
    env.FLAGS_ON.splice(0, env.FLAGS_ON.length, ...(on ? ['billing-credits'] : []));
  };
  afterAll(() => withFlag(false));

  it('sells a pack to a prepaid plan and shows the balance', async () => {
    const { owner, org } = await ownerWithOrg();
    await withOrg(db, org, (tx) =>
      tx.insert(subscriptions).values({
        orgId: org,
        planId: 'prepaid',
        status: 'active',
        contour: 'en',
        provider: 'stripe',
        currency: 'USD',
        customerId: 'cus_123',
        currentPeriodStart: new Date(Date.now() - 86_400_000),
        currentPeriodEnd: new Date(Date.now() + 86_400_000),
      }),
    );
    withFlag(false);
    expect((await call(owner, 'GET', '/api/billing')).json().credits).toBeNull();
    expect((await call(owner, 'POST', '/api/billing/credits/checkout')).statusCode).toBe(409);
    withFlag(true);
    const billing = (await call(owner, 'GET', '/api/billing')).json();
    // stripe-mock's balance fixture has a placeholder currency: nothing in USD.
    expect(billing.credits).toEqual({ balance: 0, pack: { credits: 1000, amount: '10.00' } });
    expect(billing.plans.find((p: { id: string }) => p.id === 'prepaid').checkout).toBe(true);
    const res = await call(owner, 'POST', '/api/billing/credits/checkout');
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().url).toMatch(/^https:\/\//);
  });

  it('maps a paid pack session to one credits.purchased event per session', async () => {
    const secret = 'whsec_local-dev-test';
    const provider = stripeProvider({
      contour: 'en',
      secretKey: 'sk_test_123',
      webhookSecret: secret,
      apiUrl: env.STRIPE_API_URL,
    });
    const stripe = new Stripe('sk_test_123');
    const deliver = async (type: string, object: object) => {
      const payload = JSON.stringify({
        id: `evt_${randomUUID()}`,
        object: 'event',
        type,
        created: 1_800_000_000,
        data: { object },
      });
      const signature = await stripe.webhooks.generateTestHeaderStringAsync({ payload, secret });
      return provider.webhook({
        body: payload,
        headers: { 'stripe-signature': signature },
        ip: '',
      });
    };
    const session = {
      id: 'cs_1',
      object: 'checkout.session',
      metadata: { orgId: 'org_1', planId: 'prepaid', kind: 'credits' },
      payment_status: 'paid',
      currency: 'usd',
      customer: 'cus_1',
      amount_total: 1190, // with tax: never what is granted
    };
    for (const type of ['checkout.session.completed', 'checkout.session.async_payment_succeeded']) {
      const [event] = await deliver(type, session);
      expect(event?.amount).toBe(session.amount_total); // payment for referrals, not the grant
      expect([event]).toMatchObject([
        {
          type: 'credits.purchased',
          eventId: 'cs_1',
          orgId: 'org_1',

          currency: 'USD',
        },
      ]);
    }
    expect(
      await deliver('checkout.session.completed', { ...session, payment_status: 'unpaid' }),
    ).toEqual([]);
    expect(await deliver('checkout.session.completed', { ...session, metadata: {} })).toEqual([]);
  });
});
