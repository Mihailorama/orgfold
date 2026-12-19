// SSH-only. Prints an expiring Better Auth setup link for the operator named during installation.
import { user } from '@app/db';
import { eq } from 'drizzle-orm';
import { issueSetupOtp, mailDeferred } from './auth.ts';
import { db, pool } from './db.ts';
import { env } from './env.ts';
import { assertAllowedEmail } from './signup-guard.ts';

try {
  const email = env.OPERATOR_EMAILS[0];
  if (!mailDeferred || !email)
    throw new Error('Configure one setup operator and defer SMTP first.');
  await assertAllowedEmail(email);
  const [owner] = await db.select({ id: user.id }).from(user).where(eq(user.email, email)).limit(1);
  if (owner) {
    process.stderr.write('The setup operator already exists. Connect SMTP to recover access.\n');
    process.exitCode = 3;
  } else {
    const otp = await issueSetupOtp(email);
    const url = new URL('/sign-in', env.BETTER_AUTH_URL);
    url.hash = new URLSearchParams({ setupEmail: email, setupToken: otp }).toString();
    process.stdout.write(`${url}\n`);
  }
} catch (err) {
  process.stderr.write(
    `${err instanceof Error ? err.message : 'Could not create the setup link.'}\n`,
  );
  process.exitCode = 1;
} finally {
  await pool.end();
}
