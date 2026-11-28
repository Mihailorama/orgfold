import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import { acceptTerms, requestCode, signIn } from './mail';

async function signUp(page: Page, email: string) {
  await signIn(page, email);
  await acceptTerms(page);
  await expect(page.getByLabel('Organization name')).toBeVisible();
}

test('the installation logo appears on sign-in and falls back when unavailable', async ({
  page,
}) => {
  const logoUrl = 'https://storage.example.test/public/logo.svg';
  let configuredLogo = logoUrl;
  await page.route('**/api/auth-config', (route) =>
    route.fulfill({ json: { sso: false, appName: 'Orbit', logoUrl: configuredLogo } }),
  );
  let unavailable = false;
  await page.route(logoUrl, (route) =>
    unavailable
      ? route.abort()
      : route.fulfill({
          contentType: 'image/svg+xml',
          headers: { 'access-control-allow-origin': '*' },
          body: '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>',
        }),
  );
  await page.goto('/sign-in');
  const logo = page.locator('img[data-slot="avatar-image"]');
  await expect(logo).toBeVisible();
  await expect(logo).toHaveAttribute('referrerpolicy', 'no-referrer');
  await expect(logo).toHaveAttribute('crossorigin', 'anonymous');
  await expect(page.getByText('Orbit', { exact: true })).toBeVisible();
  unavailable = true;
  await page.reload();
  await expect(page.locator('[data-slot="avatar-fallback"]')).toHaveText('O');
  await expect(logo).toHaveCount(0);

  configuredLogo = new URL('/public/logo.svg', page.url()).href;
  await page
    .context()
    .addCookies([{ url: configuredLogo, name: 'fixture-session', value: 'test' }]);
  let appLogoRequests = 0;
  await page.route(configuredLogo, (route) => {
    appLogoRequests += 1;
    return route.abort();
  });
  await page.reload();
  await expect(page.getByText('Orbit', { exact: true })).toBeVisible();
  await expect(page.locator('[data-slot="avatar-fallback"]')).toHaveText('O');
  expect(appLogoRequests).toBe(0);
});

test('sign-in refuses a disposable email address with a clear message', async ({ page }) => {
  await page.goto('/sign-in');
  await page.getByLabel('Email').fill(`${randomUUID()}@mailinator.com`);
  await page.getByRole('button', { name: 'Email me a code' }).click();
  await expect(page.getByText('This email address cannot be used')).toBeVisible();
});

test('sign up, create an organization and a project', async ({ page }) => {
  test.setTimeout(60_000);
  // On-prem default: no request leaves our own hosts (analytics sinks are env-gated).
  const hosts = new Set<string>();
  page.on('request', (req) => hosts.add(new URL(req.url()).hostname));
  await signUp(page, `${randomUUID()}@example.com`);

  await page.getByLabel('Organization name').fill('Analytical Engines');
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
  await expect(page.getByText('No projects yet')).toBeVisible();

  await page.getByRole('button', { name: 'New project' }).first().click();
  await page.getByLabel('Name').fill('Difference Engine');
  await page.getByLabel('Description (optional)').fill('Tabulates polynomial functions.');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByRole('link', { name: 'Difference Engine' })).toBeVisible();
  // The `onboarding` flag is off here: no checklist and no tour (e2e/onboarding.spec.ts).
  await expect(page.getByText('Get set up')).toHaveCount(0);
  await expect(page.getByRole('dialog')).toHaveCount(0);

  let inventoryUnavailable = true;
  await page.route('**/api/staff-agents/access', (route) =>
    inventoryUnavailable
      ? route.fulfill({ status: 502, json: { error: 'Temporary inventory failure' } })
      : route.fulfill({ json: [] }),
  );
  await page.getByRole('link', { name: 'Members', exact: true }).click();
  await expect(page.getByText('Could not load staff workspace access')).toBeVisible();
  inventoryUnavailable = false;
  const inventoryResponse = page.waitForResponse(
    (response) => response.url().endsWith('/api/staff-agents/access') && response.ok(),
  );
  await page.getByRole('button', { name: 'Retry', exact: true }).click();
  await inventoryResponse;
  await expect(page.getByRole('heading', { name: 'Staff workspace access' })).toHaveCount(0);

  // The owner is an org admin and sees the AI call log (empty: no AI configured in tests).
  await page.getByRole('link', { name: 'AI calls' }).click();
  await expect(page.getByRole('heading', { name: 'AI calls' })).toBeVisible();
  await expect(page.getByText('No AI calls match these filters.')).toBeVisible();

  // Billing: plan, usage and prices read from config/plans.json through the API.
  await page.getByRole('link', { name: 'Billing' }).click();
  await expect(page.getByRole('heading', { name: 'Billing' })).toBeVisible();
  await expect(page.getByRole('progressbar', { name: 'Projects' })).toHaveAttribute(
    'aria-valuenow',
    '1',
  );
  await expect(page.getByRole('button', { name: 'Upgrade to Pro' })).toBeVisible();

  // Data-subject rights (docs/privacy.md): the owner sees both cards and can request an export.
  await page.goto('/settings/privacy');
  await expect(page.getByText('Your data', { exact: true })).toBeVisible();
  await expect(page.getByText('Organization data', { exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Download my data' }).click();
  await expect(page.getByText('Export started', { exact: false })).toBeVisible();
  await expect(page.getByRole('list', { name: 'Requests' }).first()).toContainText('Export');

  // No third-party sink configured in tests: nothing to consent to, no foreign hosts.
  await expect(page.locator('#cc-main')).toHaveCount(0);
  // No Chatwoot configured: no Help entry and no widget request (docs/support.md).
  await expect(page.getByRole('button', { name: 'Help' })).toHaveCount(0);
  // Booking is configured in this build but its flag is off: no "Talk to us" (next test).
  await expect(page.getByRole('link', { name: 'Talk to us' })).toHaveCount(0);
  expect([...hosts]).toEqual(['localhost']);
});

// "Talk to us" (docs/crm.md) with the `booking` flag on: the build on PLAYWRIGHT_BOOKING_PORT
// (playwright.config.ts); the flag-off path is the default build above.
test('booking flag on: "Talk to us" links to the booking page', async ({ page }) => {
  await signUp(page, `${randomUUID()}@example.com`);
  await page.getByLabel('Organization name').fill('Analytical Engines');
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();

  // Same session on the other build: cookies are per host, not per port.
  await page.goto(`http://localhost:${process.env.PLAYWRIGHT_BOOKING_PORT ?? '5175'}/`);
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible({
    timeout: 15_000, // first page of this dev server
  });
  const link = page.getByRole('link', { name: 'Talk to us' }).first();
  await expect(link).toBeVisible();
  await expect(link).toHaveAttribute('href', 'https://cal.example.com/acme/demo');
});

test('sign-in code: a wrong code shows an error, resend waits for the cooldown', async ({
  page,
}) => {
  const code = await requestCode(page, `${randomUUID()}@example.com`);
  await expect(page.getByRole('button', { name: /Resend code in \d+ s/ })).toBeDisabled();
  await page.getByLabel('Code', { exact: true }).fill(code === '000000' ? '111111' : '000000');
  await expect(page.getByRole('alert')).toHaveText(/not right/);
  await page.getByLabel('Code', { exact: true }).fill(code);
  await acceptTerms(page);
  await expect(page.getByLabel('Organization name')).toBeVisible();
});

test('AI transparency page is public', async ({ page }) => {
  await page.goto('/ai-transparency');
  await expect(page.getByRole('heading', { name: 'How we use AI' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Project summaries' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Support request triage' })).toBeVisible();
  await expect(
    page.getByRole('heading', { name: 'Planning changes to our own systems' }),
  ).toBeVisible();
  // One model list per purpose that runs on it.
  await expect(page.getByText('claude-haiku-5-5', { exact: false })).toHaveCount(3);
});

test('org admin creates an API key and a webhook endpoint', async ({ page }) => {
  await signUp(page, `${randomUUID()}@example.com`);
  await page.getByLabel('Organization name').fill('Compilers');
  await page.getByRole('button', { name: 'Create organization' }).click();

  await page.getByRole('link', { name: 'API keys' }).click();
  await expect(page.getByText('No API keys yet')).toBeVisible();
  await page.getByRole('button', { name: 'New API key' }).click();
  await page.getByLabel('Name').fill('CI');
  await page.getByLabel('projects:read').check();
  await page.getByRole('button', { name: 'Create key' }).click();
  // Shown once, then only its prefix.
  await expect(page.getByRole('textbox', { name: 'Your new API key' })).toHaveValue(/^sk_/);
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByRole('cell', { name: 'CI', exact: true })).toBeVisible();

  await page.getByRole('link', { name: 'Webhooks' }).click();
  await page.getByRole('button', { name: 'Add endpoint' }).click();
  await page.getByLabel('URL').fill('https://hooks.example.com/in');
  await page.getByLabel('project.created').check();
  await page.getByRole('button', { name: 'Add endpoint' }).last().click();
  await expect(page.getByRole('textbox', { name: 'Signing secret' })).toHaveValue(/^whsec_/);
  await page.getByRole('button', { name: 'Done' }).click();
  await expect(page.getByText('https://hooks.example.com/in')).toBeVisible();
  await expect(page.getByText('No deliveries yet.')).toBeVisible();
});
