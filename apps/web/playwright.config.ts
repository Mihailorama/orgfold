import { defineConfig, devices } from '@playwright/test';
import { vaultFixture } from './e2e/vault-fixture';

for (const file of ['../../.env', '../../.env.example']) {
  try {
    process.loadEnvFile(new URL(file, import.meta.url));
  } catch {}
}

// The operator console spec (e2e/admin.spec.ts) signs up this operator; the API it starts below
// inherits the list. Set here once, so the test workers see the same address.
process.env.E2E_OPERATOR_EMAIL ??= `operator-${Date.now()}@example.com`;
process.env.E2E_STACK_OPERATOR_EMAIL ??= `stack-operator-${Date.now()}@example.com`;
process.env.E2E_SSO_OPERATOR_EMAIL ??= `sso-operator-${Date.now()}@example.com`;
process.env.E2E_VAULT_OPERATOR_EMAIL ??= `vault-operator-${Date.now()}@example.com`;
process.env.E2E_SETUP_OPERATOR_EMAIL ??= `setup-operator-${Date.now()}@example.com`;
process.env.OPERATOR_EMAILS ??= [
  process.env.E2E_OPERATOR_EMAIL,
  process.env.E2E_STACK_OPERATOR_EMAIL,
  process.env.E2E_SSO_OPERATOR_EMAIL,
  process.env.E2E_VAULT_OPERATOR_EMAIL,
  // A retry must enroll a new user, not reuse an account that already has MFA.
  process.env.E2E_VAULT_OPERATOR_EMAIL.replace('@', '+retry@'),
  process.env.E2E_SETUP_OPERATOR_EMAIL,
].join(',');
// Staff SSO (e2e/sso.spec.ts, docs/sso.md): the API registers Grafana as a client; the spec runs
// only when E2E_GRAFANA_URL points at a Grafana started with the same secret (CI does).
process.env.SSO_GRAFANA_SECRET ??= 'local-dev-grafana-sso-secret';
process.env.SSO_GRAFANA_REDIRECT_URIS ??= `${process.env.E2E_GRAFANA_URL ?? 'http://localhost:3001'}/login/generic_oauth`;
const vault = vaultFixture();
if (vault) {
  process.env.SSO_VAULTWARDEN_SECRET = 'local-dev-vault-sso-secret';
  process.env.SSO_VAULTWARDEN_REDIRECT_URIS = `${vault}/identity/connect/oidc-signin`;
}

// Override when 5173 is taken (e.g. agents running in parallel).
const webPort = process.env.PLAYWRIGHT_PORT ?? '5173';
const consentPort = process.env.PLAYWRIGHT_CONSENT_PORT ?? '5174';
const bookingPort = process.env.PLAYWRIGHT_BOOKING_PORT ?? '5175';
const onboardingPort = process.env.PLAYWRIGHT_ONBOARDING_PORT ?? '5176';
// The simultaneous builds must not invalidate each other's optimized dependency bundles.
const viteCache = (port: string) => ({ ORGFOLD_VITE_CACHE_DIR: `node_modules/.vite-e2e-${port}` });
// Booking configured everywhere (docs/crm.md); only the build on bookingPort turns its flag on.
const booking = { VITE_BOOKING_ORIGIN: 'https://cal.example.com', VITE_BOOKING_LINK: 'acme/demo' };

export default defineConfig({
  testDir: 'e2e',
  // Layout guards and screenshots run with their own config (playwright.visual.config.ts).
  testIgnore: ['layout.spec.ts', 'visual.spec.ts'],
  retries: process.env.CI ? 1 : 0,
  // TEST_RESULTS_DIR set (CI): also JUnit XML for the test report servers (docs/test-reports.md).
  reporter: process.env.TEST_RESULTS_DIR
    ? [
        [process.env.CI ? 'dot' : 'list'],
        ['junit', { outputFile: `${process.env.TEST_RESULTS_DIR}/e2e.xml` }],
      ]
    : process.env.CI
      ? 'dot'
      : 'list',
  workers: 1, // the smoke flows and the consent build share one API and Mailpit
  use: { baseURL: `http://localhost:${webPort}`, trace: 'retain-on-failure' },
  projects: [{ name: 'chromium', use: { ...devices['Desktop Chrome'] } }],
  webServer: [
    {
      command: 'pnpm --filter api start',
      // The API side of the `onboarding` flag (only the build on onboardingPort shows its UI), and
      // that build's origin, which e2e/onboarding.spec.ts writes from.
      // TRUST_PROXY: the client IP comes from x-forwarded-for (as behind Caddy in production), so
      // each e2e sign-in can have its own IP (e2e/mail.ts) and the suite stays under the per-IP
      // auth limit that many sign-ins from 127.0.0.1 would hit.
      env: {
        TRUST_PROXY: 'true',
        FLAGS_ON: [process.env.FLAGS_ON, 'onboarding', 'staff-tool-access']
          .filter(Boolean)
          .join(','),
        CORS_ORIGINS: [process.env.CORS_ORIGINS, `http://localhost:${onboardingPort}`]
          .filter(Boolean)
          .join(','),
      },
      url: `http://localhost:${process.env.PORT ?? 3000}/readyz`,
      reuseExistingServer: !process.env.CI,
    },
    {
      command: `pnpm dev --port ${webPort} --strictPort`,
      env: {
        ...viteCache(webPort),
        ...booking,
        VITE_FLAGS_ON: [process.env.VITE_FLAGS_ON, 'staff-tool-access'].filter(Boolean).join(','),
      },
      url: `http://localhost:${webPort}`,
      reuseExistingServer: !process.env.CI,
    },
    // The same app with GA4 configured, for e2e/consent.spec.ts (it aborts requests to Google).
    {
      command: `pnpm dev --port ${consentPort} --strictPort`,
      env: { ...viteCache(consentPort), VITE_GA4_ID: 'G-E2ETEST' },
      url: `http://localhost:${consentPort}`,
      reuseExistingServer: !process.env.CI,
    },
    // The same app with the `booking` flag on, for e2e/booking.spec.ts.
    {
      command: `pnpm dev --port ${bookingPort} --strictPort`,
      env: { ...viteCache(bookingPort), ...booking, VITE_FLAGS_ON: 'booking' },
      url: `http://localhost:${bookingPort}`,
      reuseExistingServer: !process.env.CI,
    },
    // The same app with the `onboarding` flag on, for e2e/onboarding.spec.ts.
    {
      command: `pnpm dev --port ${onboardingPort} --strictPort`,
      env: { ...viteCache(onboardingPort), VITE_FLAGS_ON: 'onboarding' },
      url: `http://localhost:${onboardingPort}`,
      reuseExistingServer: !process.env.CI,
    },
  ],
});
