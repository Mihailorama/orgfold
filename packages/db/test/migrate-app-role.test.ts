import { expect, it } from 'vitest';
import { appRoleCommand } from '../src/migrate-app-role.ts';

it('creates a restricted login and can rotate it without ALTER SUPERUSER on Supabase', () => {
  expect(appRoleCommand()).toContain('NOSUPERUSER NOBYPASSRLS');
  expect(appRoleCommand({ elevated: false })).toBe('ALTER ROLE %I LOGIN NOINHERIT PASSWORD %L');
  expect(() => appRoleCommand({ elevated: true })).toThrow('dedicated role');
});
