// ORGFOLD-158: one assigned writing or analysis task using Orgfold's inference-only llm-cli key.
const {
  PAPERCLIP_API_URL,
  PAPERCLIP_API_KEY,
  PAPERCLIP_AGENT_ID,
  PAPERCLIP_RUN_ID,
  ORGFOLD_LLM_TOKEN,
} = process.env;
const [provider, model] = process.argv.slice(2);

async function request(url, token, { method = 'GET', body, runId } = {}) {
  const headers = { Authorization: `Bearer ${token}` };
  if (runId) headers['X-Paperclip-Run-Id'] = runId;
  if (body) headers['Content-Type'] = 'application/json';
  return fetch(url, {
    method,
    headers,
    body: body && JSON.stringify(body),
    redirect: 'error',
    signal: AbortSignal.timeout(method === 'POST' && !runId ? 180_000 : 15_000),
  });
}

async function run() {
  if (
    !['claude', 'codex', 'gemini'].includes(provider) ||
    !model ||
    !PAPERCLIP_API_URL ||
    !PAPERCLIP_API_KEY ||
    !PAPERCLIP_AGENT_ID ||
    !PAPERCLIP_RUN_ID ||
    !ORGFOLD_LLM_TOKEN
  ) {
    throw new Error('Configure a model and an Orgfold CLI subscription first.');
  }
  async function paperclip(path, method, body, allowConflict = false) {
    const response = await request(new URL(path, PAPERCLIP_API_URL), PAPERCLIP_API_KEY, {
      method,
      body,
      runId: PAPERCLIP_RUN_ID,
    });
    if (allowConflict && response.status === 409) return null;
    if (!response.ok) throw new Error(`Paperclip returned HTTP ${response.status}.`);
    return response.json();
  }

  const inbox = await paperclip('/api/agents/me/inbox-lite');
  const issue = inbox.find(
    (row) => row.dependencyReady && ['in_progress', 'todo'].includes(row.status),
  );
  if (!issue) return;

  const path = `/api/issues/${encodeURIComponent(issue.id)}`;
  const claimed = await paperclip(
    `${path}/checkout`,
    'POST',
    { agentId: PAPERCLIP_AGENT_ID, expectedStatuses: ['in_progress', 'todo'] },
    true,
  );
  if (!claimed) return;

  const { title, description, responsibleUserId, createdByUserId } = await paperclip(path);
  const reviewer = responsibleUserId ?? createdByUserId;
  if (!reviewer) throw new Error('Assign a staff reviewer before running this task.');
  const response = await request(
    `http://llm-cli:8080/${provider}/v1/chat/completions`,
    ORGFOLD_LLM_TOKEN,
    {
      method: 'POST',
      body: {
        model,
        messages: [
          {
            role: 'system',
            content:
              'Complete the assigned writing or analysis task. Return a result for the task thread. If the task requires unavailable access or actions, say what is missing without claiming completion.',
          },
          { role: 'user', content: `${title}\n\n${description ?? ''}` },
        ],
      },
    },
  );
  if (!response.ok) throw new Error(`Orgfold inference returned HTTP ${response.status}.`);
  const comment = (await response.json()).choices?.[0]?.message?.content?.trim();
  if (!comment) throw new Error('Orgfold inference returned an empty answer.');
  await paperclip(path, 'PATCH', {
    status: 'in_review',
    assigneeAgentId: null,
    assigneeUserId: reviewer,
    comment,
  });
}

run().catch((error) => {
  // Avoid logging model content, connection details, or response bodies.
  console.error(
    error instanceof Error && error.constructor === Error
      ? error.message
      : 'Paperclip task failed.',
  );
  process.exitCode = 1;
});
