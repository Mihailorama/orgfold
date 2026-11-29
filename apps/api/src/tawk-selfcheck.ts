import { createHmac } from 'node:crypto';
import { z } from 'zod';

// ORGFOLD-99: check the deployed hook without creating a chat or a CRM delivery.
async function check() {
  const secret = process.env.TAWK_WEBHOOK_SECRET;
  const port = Number(process.env.PORT ?? 3000);
  if (!secret || !Number.isInteger(port) || port < 1 || port > 65535) return false;

  const body = JSON.stringify({ event: 'orgfold:verify' });
  const request = (signature: string) =>
    fetch(`http://127.0.0.1:${port}/api/hooks/tawk`, {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json', 'x-tawk-signature': signature },
      redirect: 'error',
      signal: AbortSignal.timeout(3000),
    });

  const signature = createHmac('sha1', secret).update(body).digest('hex');
  const alteredSignature = (signature.startsWith('0') ? '1' : '0') + signature.slice(1);
  const invalid = await request(alteredSignature);
  await invalid.body?.cancel();
  if (invalid.status !== 401) return false;

  const signed = await request(signature);
  if (!signed.ok) {
    await signed.body?.cancel();
    return false;
  }
  return z.object({ action: z.literal('ignored') }).safeParse(await signed.json()).success;
}

if (await check().catch(() => false)) {
  console.log('tawk.to webhook accepts signed probes and rejects invalid signatures');
} else {
  console.error('tawk.to webhook signature check failed');
  process.exitCode = 1;
}
