// Staff single sign-on (docs/sso.md): a signed-out operator opens Grafana, is sent to the app's
// sign-in, signs in once (code, then two-factor) and lands in Grafana as Admin, no Grafana login.
import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import * as OTPAuth from 'otpauth';
import { acceptTerms, signIn } from './mail';

const grafana = process.env.E2E_GRAFANA_URL;
test.skip(!grafana, 'needs Grafana started for SSO (docs/sso.md "Test it")');
test.describe.configure({ timeout: 180_000 });

async function enroll(page: Page, email: string, organization: string) {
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

test('Stack grants and revokes team access to Grafana', async ({ browser }) => {
  const email = process.env.E2E_SSO_OPERATOR_EMAIL!;
  // Tools need what the operator console needs: an operator with two-factor on.
  const setup = await (await browser.newContext()).newPage();
  const backupCode = await enroll(setup, email, 'Ops');

  // A fresh browser: Grafana sends it to the app, which asks for the sign-in.
  const page = await (await browser.newContext()).newPage();
  await page.goto(`${grafana}/login`);
  await expect(page).toHaveURL(/\/sign-in\?.*client_id=grafana/);
  await signIn(page, email, { open: false });
  await expect(page.getByRole('heading', { name: 'Two-factor authentication' })).toBeVisible();
  await page.getByRole('button', { name: 'Use a backup code' }).click();
  await page.getByLabel('Backup code').fill(backupCode);
  await page.getByRole('button', { name: 'Verify' }).click();

  // Grafana's first sign-in also creates its user and keys: give it time.
  await expect(page).toHaveURL(new RegExp(`^${grafana}/(?!login)`), { timeout: 30_000 });
  const me = await page.request.get(`${grafana}/api/user`);
  expect(me.status()).toBe(200);
  expect((await me.json()).email).toBe(email);
  const orgs = await (await page.request.get(`${grafana}/api/user/orgs`)).json();
  expect(orgs[0].role).toBe('Admin');

  const memberEmail = `sso-member-${randomUUID()}@example.com`;
  const memberContext = await browser.newContext();
  const member = await memberContext.newPage();
  await enroll(member, memberEmail, 'SSO Team');
  await setup.goto('/admin/stack');
  await setup.getByLabel('Find a person').fill(memberEmail);
  await setup.getByRole('button', { name: new RegExp(memberEmail) }).click();
  const role = setup.getByRole('combobox', { name: 'Grafana' });
  await role.click();
  await setup.getByRole('option', { name: 'Member', exact: true }).click();
  await expect(role).toHaveText('Member');

  await member.goto(`${grafana}/login`);
  await expect(member).toHaveURL(new RegExp(`^${grafana}/(?!login)`), { timeout: 30_000 });
  const memberOrgs = await (await member.request.get(`${grafana}/api/user/orgs`)).json();
  expect(memberOrgs[0].role).toBe('Viewer');

  await role.click();
  await setup.getByRole('option', { name: 'No access' }).click();
  await expect(setup.getByRole('alertdialog')).toContainText(memberEmail);
  await setup.getByRole('button', { name: 'Cancel', exact: true }).click();
  await expect(role).toHaveText('Member');
  await role.click();
  await setup.getByRole('option', { name: 'No access' }).click();
  await setup.getByRole('button', { name: 'Revoke access', exact: true }).click();
  await expect(role).toHaveText('No access');
  expect((await member.request.get(`${grafana}/api/user`)).status()).toBe(200);
  await member.goto('about:blank');
  await memberContext.clearCookies({ name: /^grafana_/ });

  // Follow one sign-in attempt; Grafana can automatically retry after an OAuth error.
  const next = async (url: string) => {
    const response = await member.request.get(url, { maxRedirects: 0 });
    expect(response.status()).toBe(302);
    return new URL(response.headers().location!, url);
  };
  const authorization = await next(`${grafana}/login/generic_oauth`);
  const callback = await next(authorization.href);
  expect(callback.pathname).toBe('/login/generic_oauth');
  expect(callback.searchParams.get('code')).toBeTruthy();
  expect(callback.searchParams.get('state')).toBeTruthy();
  expect((await next(callback.href)).pathname).toBe('/login');
  expect((await member.request.get(`${grafana}/api/user`)).status()).toBe(401);
});
