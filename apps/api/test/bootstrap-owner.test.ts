import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { afterAll, expect, it } from 'vitest';

const email = `setup-${randomUUID()}@example.com`;
process.env.OPERATOR_EMAILS = email;
process.env.STACK_MODES = 'smtp:skip';
const { buildApp } = await import('../src/app.ts');
const { auth } = await import('../src/auth.ts');
const { pool } = await import('../src/db.ts');
const { allowedOrigins } = await import('../src/env.ts');
const { closeTemporal } = await import('../src/temporal.ts');
const app = await buildApp();
afterAll(async () => {
  await app.close();
  await closeTemporal();
  await pool.end();
});

it('ORGFOLD-130: SSH provisions a single-use sign-in link without sending mail', async () => {
  const issue = () =>
    execFileSync(
      process.execPath,
      [fileURLToPath(new URL('../src/bootstrap-owner.ts', import.meta.url))],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    ).trim();
  const post = (url: string, payload: object) =>
    app.inject({ method: 'POST', url, headers: { origin: allowedOrigins[0] }, payload });
  const fragmentOf = (url: string) => new URLSearchParams(new URL(url).hash.slice(1));
  const replaced = fragmentOf(issue()).get('setupToken');
  const url = new URL(issue());
  expect(url.pathname).toBe('/sign-in');
  expect(url.search).toBe('');
  const fragment = new URLSearchParams(url.hash.slice(1));
  expect(fragment.get('setupEmail')).toBe(email);
  const otp = fragment.get('setupToken') ?? '';
  expect(/^[a-f0-9]{64}$/.test(otp)).toBe(true);
  const normalCode = await auth.api.createVerificationOTP({ body: { email, type: 'sign-in' } });
  expect(/^\d{6}$/.test(normalCode)).toBe(true);
  expect((await post('/api/auth/sign-in/email-otp', { email, otp: normalCode })).statusCode).toBe(
    400,
  );
  const publicIssue = await post('/api/auth/email-otp/create-verification-otp', {
    email,
    type: 'sign-in',
  });
  expect(publicIssue.statusCode).toBe(404);

  const send = await post('/api/auth/email-otp/send-verification-otp', { email, type: 'sign-in' });
  expect(send.statusCode).toBe(400);
  const wrong = await post('/api/auth/sign-in/email-otp', { email: 'employee@example.com', otp });
  expect(wrong.statusCode).toBe(400);
  expect((await post('/api/auth/sign-in/email-otp', { email, otp: replaced })).statusCode).toBe(
    400,
  );
  const signedIn = await post('/api/auth/sign-in/email-otp', { email, otp });
  expect(signedIn.statusCode).toBe(200);
  expect(signedIn.json().user.email).toBe(email);
  expect((await post('/api/auth/sign-in/email-otp', { email, otp })).statusCode).toBe(400);
  expect(issue).toThrow(/already exists/);
});
