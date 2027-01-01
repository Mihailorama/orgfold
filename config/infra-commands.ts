export const infraCommands = [
  'plan',
  'add',
  'login',
  'verify',
  'apply',
  'init-wiki',
  'backup',
  'verify-backup',
];

export const validReleaseEnvironment = (name: string) =>
  /^[a-z0-9][a-z0-9-]*$/.test(name) && !infraCommands.includes(name);
