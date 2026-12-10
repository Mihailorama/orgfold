import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

test('ORGFOLD-142: managed model probe requires a tool call and does not follow redirects', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'orgfold-staff-model-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const key = 'fixture-inference-key';
  const requests = [];
  let reply = 'tool';
  const server = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const payload = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : null;
    requests.push({ path: req.url, auth: req.headers.authorization, payload });
    if (reply === 'redirect') {
      res.writeHead(302, { location: '/unexpected' }).end();
      return;
    }
    if (reply === 'bad-http') {
      req.socket.end(`Bearer ${key}\r\n`);
      return;
    }
    const tool_calls = [
      {
        type: 'function',
        ...(reply !== 'missing-id' && { id: 'call-fixture' }),
        function: {
          name: 'orgfold_readiness_probe',
          arguments: JSON.stringify({ value: reply === 'wrong' ? true : 7 }),
        },
      },
    ];
    const message = reply === 'text' ? { content: 'The answer is 7.' } : { tool_calls };
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ choices: [{ message }] }));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  const config = join(dir, 'config.yaml');
  writeFileSync(
    config,
    JSON.stringify({
      model: {
        provider: 'custom',
        base_url: `http://127.0.0.1:${server.address().port}/v1/`,
        default: 'fixture-model',
        key_env: 'HERMES_LLM_API_KEY',
      },
    }),
  );
  const script = fileURLToPath(new URL('./staff-model-check.py', import.meta.url));
  const run = (allowHttp = true) =>
    promisify(execFile)(
      'python3',
      [
        '-c',
        'import runpy, sys; from pathlib import Path; sys.exit(runpy.run_path(sys.argv[1])["main"](Path(sys.argv[2]), allow_http=sys.argv[3] == "true"))',
        script,
        config,
        String(allowHttp),
      ],
      { env: { ...process.env, HERMES_LLM_API_KEY: key, NO_PROXY: '127.0.0.1' } },
    );

  await assert.rejects(run(false), { code: 1, stderr: /Pass --allow-http/ });
  assert.equal(requests.length, 0);
  const result = await run();
  assert.match(result.stdout, /returned the expected tool call/);
  for (const response of ['text', 'wrong', 'missing-id', 'redirect', 'bad-http']) {
    reply = response;
    await assert.rejects(run(), (error) => {
      assert.equal(error.code, 1);
      if (response === 'redirect') assert.match(error.stderr, /HTTP 302/);
      else if (response === 'bad-http') assert.match(error.stderr, /Could not reach/);
      else assert.match(error.stderr, /expected tool call/);
      assert.doesNotMatch(error.stderr, /fixture-inference-key/);
      return true;
    });
  }
  assert.equal(requests.length, 6);
  for (const { path, auth, payload } of requests) {
    assert.equal(path, '/v1/chat/completions');
    assert.equal(auth, `Bearer ${key}`);
    assert.equal(payload.model, 'fixture-model');
    assert.equal(payload.tools[0].function.name, 'orgfold_readiness_probe');
    assert.equal(payload.tools.length, 1);
    assert.equal(payload.tool_choice, 'auto');
  }
});
