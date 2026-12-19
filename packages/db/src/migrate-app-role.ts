export function appRoleCommand(existing?: { elevated: boolean }) {
  if (!existing) return 'CREATE ROLE %I LOGIN NOSUPERUSER NOBYPASSRLS NOINHERIT PASSWORD %L';
  if (existing.elevated)
    throw new Error('DATABASE_URL must use a dedicated role without SUPERUSER or BYPASSRLS');
  // ORGFOLD-99: managed PostgreSQL can reject superuser attributes even when unchanged.
  return 'ALTER ROLE %I LOGIN NOINHERIT PASSWORD %L';
}
