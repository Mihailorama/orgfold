// Operator console (docs/admin.md): an operator finds an organization, views the app as one of
// its members (banner, read-only), stops, and suspends the organization.
import { randomUUID } from 'node:crypto';
import { expect, type Page, test } from '@playwright/test';
import * as OTPAuth from 'otpauth';
import { expectAccessibleInBothThemes } from './axe';
import { acceptTerms, requestCode, signIn } from './mail';

test.describe.configure({ timeout: 120_000 });

/** Signs up (named after the address's local part) and creates an organization. */
async function signUp(page: Page, email: string, org: string) {
  await signIn(page, email);
  await acceptTerms(page);
  await page.getByLabel('Organization name').fill(org);
  await page.getByRole('button', { name: 'Create organization' }).click();
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
}

async function enableTotp(page: Page) {
  await page.getByRole('button', { name: 'Set up two-factor' }).click();
  await page.getByRole('button', { name: 'Continue' }).click();
  const secret = (await page.getByTestId('totp-secret').textContent()) ?? '';
  const totp = new OTPAuth.TOTP({ secret: OTPAuth.Secret.fromBase32(secret) });
  await page.getByLabel('Code from the app').fill(totp.generate());
  await page.getByRole('button', { name: 'Turn on' }).click();
  await page.getByRole('button', { name: 'Done' }).click();
}

// Pages poll, so a request may still be inside a route.fetch() when a test ends.
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'ignoreErrors' }));

test('owner setup opens security and the stack without creating an organization', async ({
  page,
}) => {
  const email = process.env.E2E_SETUP_OPERATOR_EMAIL!;
  const code = await requestCode(page, email);
  await page.goto('about:blank');
  const token = 'a'.repeat(64);
  // The main E2E stack has SMTP. Exercise the real session with a mailed OTP in place of the
  // bootstrap token, which is verified against the no-SMTP stack in deploy/setup/e2e.sh.
  await page.route('**/api/auth/sign-in/email-otp', async (route) => {
    const body = route.request().postDataJSON();
    expect(body).toMatchObject({ email, otp: token });
    await route.continue({ postData: { ...body, otp: code } });
  });
  const fragment = new URLSearchParams({ setupEmail: email, setupToken: token });
  await page.goto(`/sign-in#${fragment}`);
  await expect(page.getByRole('heading', { name: 'Sign in to finish setup' })).toBeVisible();
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.getByRole('button', { name: 'Sign in', exact: true }).click();
  await acceptTerms(page);
  await expect(page.getByRole('heading', { name: 'Security' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Open Stack' })).toHaveCount(0);
  expect((await page.request.get('/api/admin/me')).status()).toBe(403);
  await enableTotp(page);

  await page.route('**/api/admin/stack', async (route) => {
    const response = await route.fetch();
    const stack = await response.json();
    await route.fulfill({
      response,
      json: {
        ...stack,
        reported: true,
        profile: {
          ...stack.profile,
          address: 'https://192-0-2-1.sslip.io',
          mailFrom: null,
          paymentsConnected: false,
        },
      },
    });
  });
  await page.getByRole('link', { name: 'Open Stack' }).click();
  const setup = page.getByRole('region', { name: 'Finish setup' });
  await expect(setup.getByText('Use your own domain')).toBeVisible({ timeout: 15_000 });
  await expect(setup.getByText('Connect email')).toBeVisible();
  await expect(setup.getByText('Connect payments')).toBeVisible();
  await expect(setup.getByText('Do it later')).toHaveCount(3);

  // Exercise first-time setup without changing the model for other operators.
  let connected = false;
  await page.route('**/api/admin/ai', async (route) => {
    if (route.request().method() === 'PUT') {
      connected = true;
      return route.fulfill({ json: { ok: true } });
    }
    const response = await route.fetch();
    const ai = await response.json();
    if (connected) {
      ai.connected = { provider: 'gemini', label: 'Google Gemini API key', model: 'test' };
    }
    await route.fulfill({ response, json: ai });
  });
  await page.goto('/admin');
  await page.getByText('Google', { exact: true }).click();
  await page.getByPlaceholder('Paste the key').fill('local-dev-e2e');
  await page.getByRole('button', { name: 'Connect', exact: true }).click();
  await expect(page).toHaveURL(/\/admin\/stack$/);
  await expect(page.getByRole('button', { name: 'Make a plan' })).toBeVisible();
});

test('view as user is read-only with a banner; suspend shows members a notice', async ({
  browser,
}) => {
  const customer = await (await browser.newContext()).newPage();
  const org = `Engines ${randomUUID().slice(0, 8)}`;
  const ada = `ada-${randomUUID().slice(0, 8)}`;
  await signUp(customer, `${ada}@example.com`, org);

  const page = await (await browser.newContext()).newPage();
  await signUp(page, process.env.E2E_OPERATOR_EMAIL!, 'Support');
  // Operators need TOTP.
  await page.goto('/settings/security');
  await enableTotp(page);

  await page.goto('/admin');
  // First step: connect the agents' model (subscription or API key); skipped here.
  await expect(
    page.getByRole('heading', { name: 'Connect a model for your agents' }),
  ).toBeVisible();
  await expect(page.getByRole('radio', { name: /Anthropic/ })).toBeVisible();
  await expectAccessibleInBothThemes(page, 'admin-connect-model');
  await page.getByRole('button', { name: 'Skip for now' }).click();
  await page.getByLabel('Search').fill(org);
  await page.getByRole('link', { name: org }).click();
  await expect(page.getByRole('heading', { name: org })).toBeVisible();

  await page.getByRole('button', { name: 'View as' }).click();
  await page.getByLabel('Reason (kept in the audit log)').fill('E2E: checking the projects page');
  await page.getByRole('button', { name: 'View as user' }).click();
  const banner = page.getByRole('status').filter({ hasText: `Viewing as ${ada}` });
  await expect(banner).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'New project' }).first().click();
  await page.getByLabel('Name').fill('Should not exist');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page.getByText('read-only while viewing as a user')).toBeVisible();
  await page.keyboard.press('Escape');
  // The banner stays on every page.
  await page.getByRole('link', { name: 'Billing' }).click();
  await expect(banner).toBeVisible();

  await banner.getByRole('button', { name: 'Stop viewing' }).click();
  await expect(page.getByRole('heading', { name: ada })).toBeVisible({ timeout: 15_000 });
  await expect(page.getByText('operator.impersonation.started')).toBeVisible();

  await page.getByRole('link', { name: org }).click();
  await page.getByRole('button', { name: 'Suspend' }).click();
  await page.getByLabel('Reason (kept in the audit log)').fill('E2E: suspension check');
  await page.getByRole('button', { name: 'Suspend' }).last().click();
  await expect(page.getByText(/Suspended since/)).toBeVisible();

  await customer.reload();
  await expect(customer.getByText('This organization is suspended')).toBeVisible();
});

test('Stack prepares plans and provides setup instructions for the active organization', async ({
  page,
}) => {
  await signUp(page, process.env.E2E_STACK_OPERATOR_EMAIL!, 'Support');
  await page.goto('/settings/security');
  await enableTotp(page);
  await page.goto('/admin');
  await page.getByRole('button', { name: 'Skip for now' }).click();

  // Stack: how each component runs (STACK_MODES), live checks, and the command to add one.
  await page.getByRole('link', { name: 'Stack' }).first().click();
  await expect(page.getByRole('heading', { name: 'Stack', exact: true })).toBeVisible();
  await expectAccessibleInBothThemes(page, 'admin-stack');
  await expect(page.getByRole('button', { name: 'Make a plan' })).toBeDisabled();
  const application = page.getByRole('region', { name: 'Application' });
  await expect(application.getByText('Running', { exact: true })).toBeVisible();
  const add = page.getByRole('region', { name: 'Add to the stack' });
  await add.getByRole('button', { name: 'Add' }).first().click();
  await expect(page.getByRole('dialog').getByText(/^pnpm run infra -- add /)).toBeVisible();
  // One click makes a plan; its connect card takes the key here, never through the agent.
  const created = page.waitForResponse(
    (res) =>
      res.request().method() === 'POST' && new URL(res.url()).pathname === '/api/admin/stack/plans',
  );
  await page.getByRole('dialog').getByRole('button', { name: 'Connect the existing one' }).click();
  const response = await created;
  expect(response.status()).toBe(201);
  const { id } = await response.json();
  await expect(page.locator(`#stack-plan-${id}`)).toBeFocused();
  const card = page.getByRole('form', { name: /^Connect / }).filter({
    has: page.locator(`#connect-${id}-POSTHOG_KEY`),
  });
  const projectKey = card.getByLabel(/PostHog project API key/);
  await projectKey.fill('phc_e2e');
  const planUrl = `/api/admin/stack/plans/${id}`;
  const saving = page.waitForResponse(`**${planUrl}/connect/analytics`);
  await card.getByRole('button', { name: 'Save' }).click();
  const { revision } = await (await saving).json();
  const actions = page.getByRole('list', { name: 'Actions' }).filter({ has: card });
  await expect(actions.getByText('Ready to connect')).toBeVisible();

  // Change the saved plan outside this page after the operator has reviewed it.
  const origin = new URL(page.url()).origin;
  const edited = await page.request.put(`${planUrl}/connect/analytics`, {
    headers: { origin },
    data: { revision, values: { POSTHOG_KEY: 'phc_other' } },
  });
  expect(edited.ok()).toBe(true);
  // A refresh must not swap the plan under the operator: approval sends the reviewed revision.
  const after = (await edited.json()).revision;
  const refreshed = page.waitForResponse(
    async (res) =>
      new URL(res.url()).pathname === '/api/admin/stack/plans' &&
      (await res.json()).some((p: { revision: string }) => p.revision === after),
  );
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await refreshed;
  const approving = page.waitForResponse(`**${planUrl}/approve`);
  const item = page.getByRole('listitem').filter({ has: page.locator(`#stack-plan-${id}`) });
  await item.getByRole('button', { name: 'Approve plan' }).click();
  const approval = await approving;
  expect(approval.request().postDataJSON()).toEqual({ revision });
  expect(approval.status()).toBe(409);
  await expect(
    page.getByText('The plan changed. Reload the page and review it again.'),
  ).toBeVisible();

  // Polling an approved plan back to ready must keep the operator's draft in place.
  const approved = await page.request.post(`${planUrl}/approve`, {
    headers: { origin },
    data: { revision: (await edited.json()).revision },
  });
  expect(approved.ok()).toBe(true);
  await page.reload();
  await expect(item.getByText('Approved', { exact: true })).toBeVisible();
  const host = card.getByLabel('PostHog host');
  await host.fill('https://analytics.example.com');
  const approvedRevision = (await approved.json()).revision;
  const changed = await page.request.put(`${planUrl}/connect/analytics`, {
    headers: { origin },
    data: { revision: approvedRevision, values: { POSTHOG_KEY: 'phc_another' } },
  });
  expect(changed.ok()).toBe(true);
  const approve = item.getByRole('button', { name: 'Approve plan' });
  await expect(approve).toBeVisible({ timeout: 10_000 });
  await expect(approve).toBeDisabled(); // the draft hides a value the other session saved
  await expect(projectKey).toHaveAttribute('placeholder', 'phc_another');
  await expect(host).toHaveValue('https://analytics.example.com');
  const retry = page.waitForResponse(`**${planUrl}/connect/analytics`);
  await card.getByRole('button', { name: 'Save' }).click();
  const conflict = await retry;
  expect(conflict.request().postDataJSON().revision).toBe(approvedRevision);
  expect(conflict.status()).toBe(409);
  await expect(host).toHaveValue('https://analytics.example.com');

  // Saving one connection keeps the draft of another one in the same plan savable.
  const two = structuredClone(await changed.json());
  const [first] = two.actions;
  const fields = first.fields.map((f: { key: string }) => ({ ...f, key: `CRM_${f.key}` }));
  two.actions.push({ ...first, component: 'crm', fields });
  const sent: string[] = [];
  const plansUrl = '**/api/admin/stack/plans';
  const connectUrl = `**${planUrl}/connect/*`;
  await page.route(plansUrl, (route) => route.fulfill({ json: [two] }));
  await page.route(connectUrl, (route) => {
    sent.push(route.request().postDataJSON().revision);
    two.revision = `${sent.length}`.repeat(64);
    return route.fulfill({ json: two });
  });
  await page.reload();
  const hosts = item.getByLabel('PostHog host');
  await expect(hosts).toHaveCount(2);
  for (const n of [0, 1]) await hosts.nth(n).fill('https://analytics.example.com');
  for (const n of [0, 1]) {
    await item.getByRole('button', { name: 'Save' }).nth(n).click();
    await expect(hosts.nth(n)).toHaveValue('');
  }
  expect(sent).toEqual([(await changed.json()).revision, '1'.repeat(64)]);
  await expect(approve).toBeEnabled();

  // Edited and approved again between two polls: the page shows what the command will apply.
  two.status = 'approved';
  await page.reload();
  await expect(item.getByText('Approved', { exact: true })).toBeVisible();
  const hostField = two.actions[0].fields.find((f: { label: string }) =>
    f.label.startsWith('PostHog host'),
  );
  hostField.entered = 'https://reapproved.example.com';
  two.revision = 'a'.repeat(64);
  await expect(hosts.first()).toHaveAttribute('placeholder', hostField.entered);
  const command = item.getByText(`pnpm run infra -- apply ${id}`);
  await expect(command).toBeVisible();
  await hosts.first().fill('https://analytics.example.com');
  await expect(command).toBeHidden(); // the draft hides what the command would apply
  await hosts.first().fill('  ');
  await expect(hosts.first()).toHaveValue('');
  await expect(command).toBeVisible();

  // Another session edits the plan before this page's approval response arrives: the page must
  // not go back to the approval that no longer holds.
  two.status = 'ready';
  await page.reload();
  await expect(approve).toBeEnabled();
  const outdated = { ...structuredClone(two), status: 'approved' };
  two.revision = 'b'.repeat(64);
  const seen = page.waitForResponse(
    async (res) =>
      new URL(res.url()).pathname === '/api/admin/stack/plans' &&
      (await res.json())[0].revision === two.revision,
  );
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
  await seen;
  const approveUrl = `**${planUrl}/approve`;
  await page.route(approveUrl, (route) => route.fulfill({ json: outdated }));
  const answered = page.waitForResponse(approveUrl);
  await approve.click();
  await answered;
  await expect(approve).toBeEnabled();
  await expect(command).toBeHidden();
  await page.unroute(approveUrl);
  await page.unroute(plansUrl);
  await page.unroute(connectUrl);
  await page.reload();

  // A response from a dismissed dialog must leave a newly opened dialog in place.
  const planPath = '**/api/admin/stack/plans';
  let reportSaved!: (id: string) => void;
  const saved = new Promise<string>((resolve) => {
    reportSaved = resolve;
  });
  let deliver!: () => void;
  const delivery = new Promise<void>((resolve) => {
    deliver = resolve;
  });
  let failRefresh = false;
  await page.route(planPath, async (route) => {
    if (route.request().method() !== 'POST') {
      if (failRefresh) return route.fulfill({ status: 503 });
      return route.continue();
    }
    const delayed = await route.fetch();
    reportSaved((await delayed.json()).id);
    await delivery;
    await route.fulfill({ response: delayed });
  });
  const addButton = add.getByRole('button', { name: 'Add' }).first();
  const dialog = page.getByRole('dialog');
  try {
    await addButton.click();
    await dialog.getByRole('button', { name: 'Connect the existing one' }).click();
    const delayedPlanId = await saved;
    await page.keyboard.press('Escape');
    await expect(dialog).toBeHidden();
    await addButton.click();
    failRefresh = true;
    deliver();
    await expect(page.getByText('Plan created', { exact: true })).toBeVisible();
    await expect(dialog).toBeVisible();
    await expect(page.locator(`#stack-plan-${delayedPlanId}`)).toBeAttached();
    await page.keyboard.press('Escape');
  } finally {
    deliver();
    await page.unroute(planPath);
  }

  const integrations = page.getByRole('region', { name: 'Organization integrations' });
  await expect(integrations.getByText('Workflow automation (n8n)')).toBeVisible();
  await expect(integrations.getByText('Configure for Support.')).toBeVisible();
  const desktop = page.viewportSize()!;
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(integrations.getByRole('link', { name: 'Open Webhooks' })).toBeVisible();
  expect(await integrations.evaluate((section) => section.scrollWidth <= section.clientWidth)).toBe(
    true,
  );
  await page.setViewportSize(desktop);
  const endpoints = page.waitForResponse(
    (res) =>
      res.request().method() === 'GET' && new URL(res.url()).pathname === '/api/webhooks/endpoints',
  );
  await integrations.getByRole('link', { name: 'Open Webhooks' }).click();
  expect((await endpoints).ok()).toBe(true);
  await expect(page.getByRole('heading', { name: 'Webhooks', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Connect n8n' }).click();
  await expect(page.getByRole('dialog', { name: 'Connect n8n' })).toBeVisible();

  // Simulate the previous organization and membership arriving after the session switched.
  const previousOrg = await page.request.get('/api/auth/organization/get-full-organization');
  const previousMember = await page.request.get('/api/auth/organization/get-active-member');
  expect(previousOrg.ok()).toBe(true);
  expect(previousMember.ok()).toBe(true);
  const secondOrg = await page.request.post('/api/auth/organization/create', {
    headers: { origin },
    data: { name: 'Second workspace', slug: randomUUID() },
  });
  expect(secondOrg.ok()).toBe(true);
  const secondId = (await secondOrg.json()).id;
  const switched = await page.request.post('/api/auth/organization/set-active', {
    headers: { origin },
    data: { organizationId: secondId },
  });
  expect(switched.ok()).toBe(true);
  const session = await page.request.get('/api/auth/get-session');
  expect(session.ok()).toBe(true);
  expect((await session.json()).session.activeOrganizationId).toBe(secondId);
  const staleOrg = await previousOrg.json();
  const staleMember = await previousMember.json();
  await page.route('**/api/auth/organization/get-full-organization**', (route) =>
    route.fulfill({ json: staleOrg }),
  );
  await page.route('**/api/auth/organization/get-active-member**', (route) =>
    route.fulfill({ json: staleMember }),
  );
  await page.goto('/admin/stack');
  await expect(integrations.getByRole('link', { name: 'Select an organization' })).toBeVisible();
  await expect(integrations.getByRole('link', { name: 'Open Webhooks' })).toHaveCount(0);

  await page.unroute('**/api/auth/organization/get-full-organization**');
  await page.unroute('**/api/auth/organization/get-active-member**');
  const cleared = await page.request.post('/api/auth/organization/set-active', {
    headers: { origin },
    data: { organizationId: null },
  });
  expect(cleared.ok()).toBe(true);
  await page.goto('/admin/stack');
  await expect(integrations.getByRole('link', { name: 'Select an organization' })).toBeVisible();
  const backups = page.getByRole('region', { name: 'Backups' });
  await expect(backups).toHaveCount(0);

  // The installed wiki has a separate first-owner step. An external wiki has its own setup.
  let wikiMode: 'install' | 'connect' = 'install';
  await page.route('**/api/admin/stack', async (route) => {
    const response = await route.fetch();
    const stack = await response.json();
    const components = stack.components.map((component: { id: string }) =>
      component.id === 'wiki' ? { ...component, mode: wikiMode } : component,
    );
    await route.fulfill({
      response,
      json: { ...stack, components, backupsConfigured: true, releaseVersion: 'v1.2.3-preview' },
    });
  });
  await page.context().grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  const release = page.getByRole('region', { name: 'Release' });
  await expect(release.getByText('v1.2.3-preview', { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 480 });
  await release.getByRole('button', { name: 'Update this installation' }).click();
  const update = page.getByRole('dialog', { name: 'Update this installation' });
  await expect(update.getByRole('button', { name: 'Copy' })).toHaveCount(0);
  await update.getByLabel('Deployment environment').fill('staging');
  const verify = update.getByText('pnpm run infra -- verify staging', { exact: true });
  await verify.scrollIntoViewIfNeeded();
  await expect(verify).toBeInViewport();
  await update.getByRole('button', { name: 'Copy' }).first().click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe('pnpm run infra -- plan staging');
  await page.keyboard.press('Escape');
  await expect(update).toHaveCount(0);
  await page.setViewportSize({ width: 390, height: 844 });
  await expect(backups).toBeVisible();
  await expect(backups.getByText('pnpm run infra -- backup', { exact: true })).toBeVisible();
  await backups.getByRole('button', { name: 'Copy' }).last().click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe('pnpm run infra -- verify-backup');
  const setup = page.getByText('Set up wiki owner', { exact: true });
  await expect(setup).toBeVisible();
  await setup.focus();
  await page.keyboard.press('Enter');
  const wiki = page.getByRole('region', { name: 'Wiki owner setup' });
  await expect(wiki).toBeVisible();
  expect(await wiki.evaluate((section) => section.scrollWidth <= section.clientWidth)).toBe(true);
  await wiki.getByRole('button', { name: 'Copy' }).click();
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toBe('pnpm run infra -- init-wiki production < /path/to/private-wiki-owner.json');
  await page.setViewportSize(desktop);
  await wiki.scrollIntoViewIfNeeded();
  await expectAccessibleInBothThemes(page, 'admin-wiki-owner');
  await setup.click();
  await expect(wiki).toHaveCount(0);
  wikiMode = 'connect';
  await page.getByRole('button', { name: 'Check again' }).click();
  const wikiLabel = page.getByRole('region', { name: 'Product tools' }).getByText('Team wiki', {
    exact: true,
  });
  await expect(wikiLabel.locator('..').getByText('Connected', { exact: true })).toBeVisible();
  await expect(setup).toHaveCount(0);
});
