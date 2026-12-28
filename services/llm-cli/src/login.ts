import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { type Config, loginFile } from './server.ts';

// ORGFOLD-87: docker compose exec gives the CLI the operator's terminal, outside service logs.
async function login() {
  const cli = process.argv[2];
  if (
    !process.stdin.isTTY ||
    !process.stdout.isTTY ||
    !process.stderr.isTTY ||
    !cli ||
    !['claude', 'codex', 'gemini'].includes(cli)
  )
    return false;
  const config: Config = JSON.parse(
    await readFile(process.env.LLM_CLI_CONFIG ?? '/etc/llm-cli/config.json', 'utf8'),
  );
  const file = loginFile(config, cli);
  if (!file) return false;
  const home = await mkdtemp(join(tmpdir(), 'llm-cli-login-'));
  try {
    const args =
      cli === 'claude' ? ['setup-token'] : cli === 'codex' ? ['login', '--device-auth'] : [];
    if (cli === 'gemini') process.stdout.write('Sign in with Google, then enter /quit.\n');
    const result = spawnSync(cli, args, {
      cwd: home,
      stdio: 'inherit',
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TERM: process.env.TERM,
        LANG: 'C.UTF-8',
        DISABLE_AUTOUPDATER: '1',
        NO_BROWSER: 'true',
      },
    });
    if (result.status !== 0) return false;
    let value: string;
    if (cli === 'claude') {
      // Terminal mode with no output stream keeps pasted input hidden.
      const prompt = createInterface({ input: process.stdin, terminal: true });
      try {
        process.stdout.write('Paste the token claude setup-token printed: ');
        value = (await prompt.question('')).trim();
      } finally {
        prompt.close();
        process.stdout.write('\n');
      }
      if (!/^[A-Za-z0-9._-]{20,512}$/.test(value)) return false;
    } else {
      const rel = cli === 'codex' ? '.codex/auth.json' : '.gemini/oauth_creds.json';
      value = await readFile(join(home, rel), 'utf8');
      const auth = JSON.parse(value);
      if (cli === 'codex' ? !auth.tokens?.access_token || auth.OPENAI_API_KEY : !auth.access_token)
        return false;
    }
    const stage = await mkdtemp(join(dirname(file), '.login-'));
    try {
      await writeFile(join(stage, 'login'), value, { mode: 0o600 });
      await rename(join(stage, 'login'), file);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    return true;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

if (!(await login().catch(() => false))) process.exitCode = 1;
