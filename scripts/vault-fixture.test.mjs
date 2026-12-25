import assert from 'node:assert/strict';
import { test } from 'node:test';
import { vaultFixture } from '../apps/web/e2e/vault-fixture.ts';

const local = { E2E_VAULT_URL: 'https://localhost:8223' };

test('the Vaultwarden browser fixture is opt-in and accepts only its dedicated local address', () => {
  assert.equal(vaultFixture({}), undefined);
  assert.equal(vaultFixture(local), 'https://localhost:8223');
  for (const url of [
    'https://vault.example.com',
    'http://localhost:8223',
    'http://localhost:8222',
    'http://127.0.0.1:8223',
    'https://localhost:8223/other',
    'https://localhost:8223?token=local-dev-fixture',
  ]) {
    assert.throws(() => vaultFixture({ E2E_VAULT_URL: url }), /disposable fixture/);
  }
});

test('the native client authority and the advertised app issuer must match', () => {
  assert.equal(
    vaultFixture({ ...local, BETTER_AUTH_URL: 'http://localhost:5173', PLAYWRIGHT_PORT: '5173' }),
    'https://localhost:8223',
  );
  assert.throws(
    () => vaultFixture({ ...local, BETTER_AUTH_URL: 'https://app.example.com' }),
    /localhost:5173 issuer/,
  );
  assert.throws(() => vaultFixture({ ...local, PLAYWRIGHT_PORT: '5174' }), /localhost:5173 issuer/);
});
