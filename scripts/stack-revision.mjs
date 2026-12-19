import { createHmac } from 'node:crypto';

export function stackConfigRevision(env) {
  if (!env.BETTER_AUTH_SECRET || !env.STACK_MODES) return '';
  const entries = Object.keys(env)
    .filter((key) => key !== 'STACK_CONFIG_REVISION')
    .sort()
    .map((key) => [key, env[key]]);
  return createHmac('sha256', env.BETTER_AUTH_SECRET).update(JSON.stringify(entries)).digest('hex');
}
