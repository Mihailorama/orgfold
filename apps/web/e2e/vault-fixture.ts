/** Only the disposable fixture may receive the test account and example master password. */
export function vaultFixture(env: Record<string, string | undefined> = process.env) {
  const url = env.E2E_VAULT_URL;
  if (!url) return;
  if (url !== 'https://localhost:8223') {
    throw new Error('E2E_VAULT_URL must be https://localhost:8223 for the disposable fixture');
  }
  if (
    (env.BETTER_AUTH_URL && env.BETTER_AUTH_URL !== 'http://localhost:5173') ||
    (env.PLAYWRIGHT_PORT && env.PLAYWRIGHT_PORT !== '5173')
  ) {
    throw new Error('The Vaultwarden fixture requires the default localhost:5173 issuer');
  }
  return url;
}
