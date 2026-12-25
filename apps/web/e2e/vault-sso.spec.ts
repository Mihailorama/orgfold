// ORGFOLD-97: the pinned native client, not a mock OIDC consumer or the team vault.
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, type Locator, test } from '@playwright/test';
import { expectAccessible } from './axe';
import { enrollStaff } from './mail';
import { vaultFixture } from './vault-fixture';

const vault = vaultFixture();
test.skip(!vault, 'needs the disposable vault-sso-test profile (docs/sso.md)');
test.describe.configure({ timeout: 180_000 });

test('Vaultwarden member sign-in follows the grant while local-password access stays separate', async ({
  browser,
}) => {
  const operator = await (await browser.newContext()).newPage();
  const images = join(process.env.RUNNER_TEMP ?? tmpdir(), 'orgfold-vault-ui');
  await mkdir(images, { recursive: true });
  const capture = async (target: Locator, state: string) => {
    for (const width of [1280, 390]) {
      await operator.setViewportSize({ width, height: 900 });
      for (const colorScheme of ['light', 'dark'] as const) {
        await operator.emulateMedia({ colorScheme });
        await expect(operator.locator('html')).toHaveClass(
          colorScheme === 'dark' ? /dark/ : /^(?!.*dark)/,
        );
        await expectAccessible(operator, `Vaultwarden ${state} ${width} ${colorScheme}`);
        await target.screenshot({ path: join(images, `${state}-${width}-${colorScheme}.png`) });
      }
    }
    await operator.setViewportSize({ width: 1280, height: 900 });
    await operator.emulateMedia({ colorScheme: 'light' });
  };
  const operatorEmail = process.env.E2E_VAULT_OPERATOR_EMAIL!;
  await enrollStaff(
    operator,
    test.info().retry ? operatorEmail.replace('@', '+retry@') : operatorEmail,
    'Vault operators',
  );
  const email = `vault-member-${randomUUID()}@example.com`;
  // Only the guarded, disposable loopback vault uses an ephemeral self-signed certificate.
  const memberContext = await browser.newContext({ ignoreHTTPSErrors: true });
  const member = await memberContext.newPage();
  await enrollStaff(member, email, 'Vault team');

  const { appName } = await (await operator.request.get('/api/auth-config')).json();
  expect(appName).toBeTruthy();
  await operator.goto('/admin/stack');
  await operator.getByLabel('Find a person').fill(email);
  await operator.getByRole('button', { name: new RegExp(email) }).click();
  await expect(operator.locator('#vaultwarden-sign-in-help')).toHaveText(
    `${appName} sign-in only. Vaultwarden manages passwords, vaults and collection access.`,
  );
  const role = operator.getByRole('combobox', { name: 'Vaultwarden' });
  await role.click();
  await expect(operator.getByRole('option', { name: 'Admin', exact: true })).toHaveCount(0);
  await operator.getByRole('option', { name: 'Member', exact: true }).click();
  await expect(role).toHaveText('Member');
  await capture(operator.locator('[data-slot="card"]').filter({ has: role }).last(), 'member');

  const identifier = '00000000-01DC-01DC-01DC-000000000000';
  const lookupPath = '/api/organizations/domain/sso/verified';
  const boundaries: {
    path: string;
    status: number;
    contentType: string;
    hasIdentifier?: boolean;
  }[] = [];
  const consoleErrors: { path: string; kind: string }[] = [];
  member.on('console', (message) => {
    if (message.type() === 'error') {
      consoleErrors.push({
        path: URL.parse(message.location().url)?.pathname ?? '',
        kind: message.text().includes('Insecure URL not allowed')
          ? 'insecure-url'
          : 'console-error',
      });
    }
  });
  member.on('pageerror', () => consoleErrors.push({ path: '', kind: 'page-error' }));
  member.on('requestfailed', (request) =>
    consoleErrors.push({ path: new URL(request.url()).pathname, kind: 'network-error' }),
  );
  member.on('response', (response) => {
    const path = new URL(response.url()).pathname;
    if (
      path === lookupPath ||
      path.startsWith('/identity/') ||
      path.startsWith('/api/auth/oauth2/')
    ) {
      boundaries.push({
        path,
        status: response.status(),
        contentType: response.headers()['content-type'] ?? '',
      });
    }
  });
  const password = 'local-dev-Only-for-this-vault-test-7!';
  try {
    await member.goto(vault!, { timeout: 30_000 });
    await member.locator('input[type=email].vw-email-sso').fill(email);
    const [lookup] = await Promise.all([
      member.waitForResponse((response) => new URL(response.url()).pathname === lookupPath, {
        timeout: 30_000,
      }),
      member.getByRole('button', { name: /Use single sign-on/ }).click({ timeout: 30_000 }),
    ]);
    const lookupBody = await lookup.json().catch(() => null);
    const boundary = boundaries.findLast((response) => response.path === lookupPath);
    if (boundary)
      boundary.hasIdentifier = typeof lookupBody?.data?.[0]?.organizationIdentifier === 'string';
    expect(lookup.status()).toBe(200);
    expect(lookup.headers()['content-type']).toContain('application/json');
    expect(lookupBody?.data?.[0]?.organizationIdentifier).toBe(identifier);
    await expect(member.getByRole('button', { name: 'Create account', exact: true })).toBeVisible({
      timeout: 30_000,
    });
  } catch (error) {
    const current = new URL(member.url());
    await writeFile(
      join(images, `native-sso-failure-${test.info().retry}.json`),
      JSON.stringify({
        path: current.pathname,
        route: current.hash.split('?')[0],
        boundaries,
        consoleErrors,
      }),
    );
    await member.screenshot({ path: join(images, `native-sso-failure-${test.info().retry}.png`) });
    throw error;
  }
  await member.getByLabel(/^Master password/).fill(password);
  await member.getByLabel(/^Confirm master password/).fill(password);
  await member.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(member.getByTitle('All vaults', { exact: true })).toBeVisible();

  await test.step('the documented direct SSO bookmark opens the same native user', async () => {
    const directContext = await browser.newContext({ ignoreHTTPSErrors: true });
    await directContext.addCookies(
      await memberContext.cookies('http://localhost:5173/api/auth/oauth2/authorize'),
    );
    const direct = await directContext.newPage();
    await direct.goto(`${vault}/#/sso?identifier=${identifier}`);
    await direct.getByLabel(/^Master password/).fill(password);
    await direct.getByRole('button', { name: 'Unlock', exact: true }).click();
    await expect(direct.getByTitle('All vaults', { exact: true })).toBeVisible();
    await directContext.close();
  });

  await role.click();
  await operator.getByRole('option', { name: 'No SSO access' }).click();
  await expect(operator.getByRole('alertdialog')).toContainText(
    `New sign-ins through ${appName} will be blocked for ${email}.`,
  );
  await expect(operator.getByRole('alertdialog')).toContainText(
    'Existing Vaultwarden sessions, password login and API keys may still work.',
  );
  await capture(operator.getByRole('alertdialog'), 'revoke');
  await operator.getByRole('button', { name: 'Revoke SSO access', exact: true }).click();
  await expect(role).toHaveText('No SSO access');

  // Keep the synthetic user's Orgfold session, but no Vaultwarden client state.
  const freshContext = await browser.newContext({ ignoreHTTPSErrors: true });
  await freshContext.addCookies(
    await memberContext.cookies('http://localhost:5173/api/auth/oauth2/authorize'),
  );
  const fresh = await freshContext.newPage();
  await fresh.goto(vault!);
  await fresh.locator('input[type=email].vw-email-sso').fill(email);
  const denied = fresh.waitForResponse(
    (response) =>
      new URL(response.url()).pathname === '/identity/connect/token' &&
      response.request().method() === 'POST',
  );
  await fresh.getByRole('button', { name: /Use single sign-on/ }).click();
  const response = await denied;
  expect(response.status()).toBe(400);
  expect((await response.json()).access_token).toBeUndefined();

  // SSO_ONLY remains opt-in: removing an SSO grant does not disable the native user.
  const local = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
  await local.goto(vault!);
  await local.locator('input[type=email].vw-email-sso').fill(email);
  await local.getByRole('button', { name: 'Other', exact: true }).click();
  await local.getByLabel(/^Master password/).fill(password);
  await local.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(local.getByTitle('All vaults', { exact: true })).toBeVisible();
});
