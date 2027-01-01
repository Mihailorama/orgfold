import Stripe from 'stripe';
import { z } from 'zod';
import { contour } from './billing/plans.ts';

// ORGFOLD-167: run inside the API container. Never print provider responses or SDK errors.
async function check() {
  const { BILLING_CONTOUR, STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, PORT } = process.env;
  if (!BILLING_CONTOUR || BILLING_CONTOUR !== process.argv[2]) return false;
  const { provider } = contour(BILLING_CONTOUR);
  if (provider === 'manual') return !STRIPE_SECRET_KEY && !STRIPE_WEBHOOK_SECRET;
  if (provider !== 'stripe' || !STRIPE_SECRET_KEY || !STRIPE_WEBHOOK_SECRET) return false;

  const stripe = new Stripe(STRIPE_SECRET_KEY, {
    httpClient: Stripe.createFetchHttpClient(),
    maxNetworkRetries: 0,
    timeout: 5000,
  });
  await stripe.prices.list({ limit: 1 });

  // The adapter ignores unknown event types, so the probe starts no workflows.
  const payload = JSON.stringify({ type: 'orgfold.verify' });
  const signature = await stripe.webhooks.generateTestHeaderStringAsync({
    payload,
    secret: STRIPE_WEBHOOK_SECRET,
  });
  const response = await fetch(
    `http://127.0.0.1:${Number(PORT ?? 3000)}/api/billing/webhooks/stripe`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature },
      body: payload,
      redirect: 'error',
      signal: AbortSignal.timeout(5000),
    },
  );
  return (
    response.ok && z.object({ received: z.literal(0) }).safeParse(await response.json()).success
  );
}

if (!(await check().catch(() => false))) process.exitCode = 1;
