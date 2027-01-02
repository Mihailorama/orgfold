import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { stripVTControlCharacters } from 'node:util';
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
    // Read the token setup-token prints, without a transcript.
    const args =
      cli === 'claude'
        ? ['-qec', 'claude setup-token', '/dev/null']
        : cli === 'codex'
          ? ['login', '--device-auth']
          : [];
    if (cli === 'gemini') process.stdout.write('Sign in with Google, then enter /quit.\n');
    const child = spawn(cli === 'claude' ? 'script' : cli, args, {
      cwd: home,
      stdio: ['inherit', cli === 'claude' ? 'pipe' : 'inherit', 'inherit'],
      env: {
        PATH: process.env.PATH,
        HOME: home,
        TERM: process.env.TERM,
        LANG: 'C.UTF-8',
        DISABLE_AUTOUPDATER: '1',
        NO_BROWSER: 'true',
      },
    });
    child.stdout?.pipe(process.stdout, { end: false });
    let output = '';
    child.stdout?.on('data', (chunk) => {
      output = (output + chunk).slice(-65_536);
    });
    const [status] = await once(child, 'close');
    if (status !== 0) return false;
    let value: string;
    if (cli === 'claude') {
      // It wraps at the terminal width: join the lines that hold nothing but token characters.
      const issued = stripVTControlCharacters(output).match(
        /\bsk-ant-oat[\w.-]+(?:[ \t]*\r?\n[ \t]*[\w.-]+(?=[ \t]*(?:\r?\n|$)))*/g,
      );
      value = issued?.at(-1)?.replace(/\s/g, '') ?? '';
      // A real one has about 108 characters. A part of it must not replace the working login.
      if (value.length < 90) return false;
    } else {
      const rel = cli === 'codex' ? '.codex/auth.json' : '.gemini/oauth_creds.json';
      value = await readFile(join(home, rel), 'utf8');
      const auth = JSON.parse(value);
      if (cli === 'codex' ? !auth.tokens?.access_token || auth.OPENAI_API_KEY : !auth.access_token)
        return false;
    }
    const stage = await mkdtemp(join(dirname(file), '.login-'));
    try {
      const staged = join(stage, 'login');
      await writeFile(staged, value, { mode: 0o600 });
      if (cli !== 'gemini') {
        // Refreshes keep the inode. Deploy snapshots an SSH-owned file as the unmanaged login.
        const { ino } = await stat(staged, { bigint: true });
        await writeFile(join(stage, 'owner'), String(ino), { mode: 0o600 });
        await rename(join(stage, 'owner'), `${file}.ssh`);
      }
      await rename(staged, file);
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
    return true;
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}

if (!(await login().catch(() => false))) process.exitCode = 1;
