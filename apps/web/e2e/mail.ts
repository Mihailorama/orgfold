// Shared by the e2e specs.
// The worker delivers every mail to the compose Mailpit; read it like the user's inbox would.
import { expect, type Page } from '@playwright/test';
import * as OTPAuth from 'otpauth';

const mailpit = process.env.MAILPIT_URL ?? 'http://localhost:8025';
type Summary = { ID: string; Subject: string };
const inbox = async (to: string): Promise<Summary[]> =>
  (
    await (
      await fetch(`${mailpit}/api/v1/search?${new URLSearchParams({ query: `to:${to}` })}`)
    ).json()
  ).messages;

/** Text of the newest mail to `to` whose subject matches and whose id is not in `seen`. */
async function mailText(to: string, subject: RegExp, seen: string[] = []): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const hit = (await inbox(to)).find((m) => subject.test(m.Subject) && !seen.includes(m.ID));
    if (hit) return (await (await fetch(`${mailpit}/api/v1/message/${hit.ID}`)).json()).Text;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`no mail to ${to} in Mailpit: are Mailpit and the worker (pnpm worker) up?`);
}

/**
 * Asks for a sign-in code on the sign-in page; returns the mailed code without entering it.
 * Signs up on first use: the account is named after the address's local part.
 */
export async function requestCode(
  page: Page,
  email: string,
  { open = true } = {},
): Promise<string> {
  const seen = (await inbox(email)).map((m) => m.ID);
  // One client IP per sign-in (the API trusts x-forwarded-for in e2e, playwright.config.ts): the
  // per-IP auth limit then applies per simulated user, like in production.
  const ip = `10.${[0, 0, 0].map(() => Math.floor(Math.random() * 250)).join('.')}`;
  await page.setExtraHTTPHeaders({ 'x-forwarded-for': ip });
  if (open) await page.goto('/sign-in'); // else the page is already there (e.g. SSO, sso.spec.ts)
  await page.getByLabel('Email').fill(email);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByRole('heading', { name: 'Check your email' })).toBeVisible();
  return (await mailText(email, /sign-in code/, seen)).match(/\b\d{6}\b/)![0];
}

/** Signs in (or up) with the mailed code; the 6th digit submits. */
export async function signIn(page: Page, email: string, opts?: { open?: boolean }) {
  const code = await requestCode(page, email, opts);
  await page.getByLabel('Code', { exact: true }).fill(code);
}

/** Sign-up's last step (docs/legal.md): accept the terms and confirm the age. */
export async function acceptTerms(page: Page) {
  await expect(page.getByRole('heading', { name: 'Before you continue' })).toBeVisible();
  await page.getByRole('checkbox', { name: /I agree to the Terms of service/ }).check();
  await page.getByRole('checkbox', { name: /years old/ }).check();
  await page.getByRole('button', { name: 'Accept and continue' }).click();
}

/** Enroll a staff fixture with a fresh session-level two-factor proof. */
export async function enrollStaff(page: Page, email: string, organization: string) {
  await signIn(page, email);
  await acceptTerms(page);
  await page.getByLabel('Organization name').fill(organization);
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
  await page.goto('/settings/security');
  await page.getByRole('button', { name: 'Set up two-factor' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  const secret = (await page.getByTestId('totp-secret').textContent()) ?? '';
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) });
  await page.getByLabel('Code from the app').fill(totp.generate());
  await page.getByRole('button', { name: 'Turn on' }).click();
  const backupCode = await page
    .getByRole('list', { name: 'Backup codes' })
    .getByRole('listitem')
    .first()
    .textContent();
  await page.getByRole('button', { name: 'Done' }).click();
  return backupCode!;
}
