import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('../deploy/paperclip-agent.mjs', import.meta.url));

test('Paperclip hands a subscription result back to the staff member who created the task', () => {
  const mock = `
    import assert from 'node:assert/strict';
    let calls = 0;
    globalThis.fetch = async (target, options) => {
      const url = new URL(target);
      calls++;
      if (url.pathname === '/api/agents/me/inbox-lite') {
        return Response.json([{ id: 'issue-1', status: 'todo', dependencyReady: true }]);
      }
      if (url.pathname.endsWith('/checkout')) {
        assert.equal(options.headers['X-Paperclip-Run-Id'], 'run-1');
        return Response.json({ id: 'issue-1' });
      }
      if (url.hostname === 'llm-cli') {
        assert.equal(options.headers.Authorization, 'Bearer inference-key');
        assert.equal(JSON.parse(options.body).model, 'example-model');
        return Response.json({ choices: [{ message: { content: 'Example answer' } }] });
      }
      if (options.method === 'PATCH') {
        assert.deepEqual(JSON.parse(options.body), {
          status: 'in_review', assigneeAgentId: null, assigneeUserId: 'staff-1', comment: 'Example answer',
        });
        return Response.json({ status: 'in_review' });
      }
      return Response.json({ title: 'Example task', createdByUserId: 'staff-1' });
    };
    process.on('exit', () => assert.equal(calls, 5));
  `;
  const result = spawnSync(
    process.execPath,
    [
      '--import',
      `data:text/javascript,${encodeURIComponent(mock)}`,
      script,
      'codex',
      'example-model',
    ],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        PAPERCLIP_API_URL: 'http://127.0.0.1:3100',
        PAPERCLIP_API_KEY: 'run-key',
        PAPERCLIP_AGENT_ID: 'agent-1',
        PAPERCLIP_RUN_ID: 'run-1',
        ORGFOLD_LLM_TOKEN: 'inference-key',
      },
    },
  );
  assert.equal(result.status, 0, result.stderr);
});
