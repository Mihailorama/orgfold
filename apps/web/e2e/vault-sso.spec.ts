// ORGFOLD-97: the pinned native client, not a mock OIDC consumer or the team vault.
import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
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
  await enrollStaff(operator, process.env.E2E_VAULT_OPERATOR_EMAIL!, 'Vault operators');
  const email = `vault-member-${randomUUID()}@example.com`;
  const memberContext = await browser.newContext();
  const member = await memberContext.newPage();
  await enrollStaff(member, email, 'Vault team');

  await operator.goto('/admin/stack');
  await operator.getByLabel('Find a person').fill(email);
  await operator.getByRole('button', { name: new RegExp(email) }).click();
  const role = operator.getByRole('combobox', { name: 'Vaultwarden' });
  await role.click();
  await expect(operator.getByRole('option', { name: 'Admin', exact: true })).toHaveCount(0);
  await operator.getByRole('option', { name: 'Member', exact: true }).click();
  await expect(role).toHaveText('Member');
  await capture(
    operator
      .locator('section')
      .filter({ has: operator.getByRole('heading', { name: 'Team tool access', exact: true }) })
      .last(),
    'member',
  );

  await member.goto(vault!);
  await member.locator('input[type=email].vw-email-sso').fill(email);
  await member.getByRole('button', { name: /Use single sign-on/ }).click();
  const password = 'local-dev-Only-for-this-vault-test-7!';
  await member.getByLabel(/^Master password/).fill(password);
  await member.getByLabel(/^Confirm master password/).fill(password);
  await member.getByRole('button', { name: 'Create account', exact: true }).click();
  await expect(member.getByTitle('All vaults', { exact: true })).toBeVisible();

  await role.click();
  await operator.getByRole('option', { name: 'No SSO access' }).click();
  await expect(operator.getByRole('alertdialog')).toContainText(email);
  await expect(operator.getByRole('alertdialog')).toContainText(
    'Existing Vaultwarden sessions, password login and API keys may still work.',
  );
  await capture(operator.getByRole('alertdialog'), 'revoke');
  await operator.getByRole('button', { name: 'Revoke SSO access', exact: true }).click();
  await expect(role).toHaveText('No SSO access');

  // Keep the synthetic user's Orgfold session, but no Vaultwarden client state.
  const freshContext = await browser.newContext();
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
  const local = await (await browser.newContext()).newPage();
  await local.goto(vault!);
  await local.locator('input[type=email].vw-email-sso').fill(email);
  await local.getByRole('button', { name: 'Other', exact: true }).click();
  await local.getByLabel(/^Master password/).fill(password);
  await local.getByRole('button', { name: 'Log in', exact: true }).click();
  await expect(local.getByTitle('All vaults', { exact: true })).toBeVisible();
});
