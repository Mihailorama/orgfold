import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

test('stack planning requires every response to meet the contract and a fresh report', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'orgfold-stack-eval-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const file of [
    'config/ai-models.json',
    'evals/stack.plan/promptfooconfig.json',
    'prompts/judge/stack.plan.v1.md',
  ]) {
    const target = join(root, file);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(new URL(`../${file}`, import.meta.url), target);
  }
  const mockDocker = join(root, 'docker');
  writeFileSync(
    mockDocker,
    '#!/bin/sh\nif [ -n "$ORGFOLD_TEST_ALIEN_REPORT" ]; then\n' +
      '  printf "%s\\n" "$ORGFOLD_TEST_ALIEN_REPORT" > evals/stack.plan/.out/results.json\n' +
      '  exit 41\nfi\n[ -n "$ORGFOLD_TEST_EVAL_REPORT" ] || exit 41\n' +
      'for out do :; done\nprintf "%s\\n" "$ORGFOLD_TEST_EVAL_REPORT" > "$out"\n',
    { mode: 0o700 },
  );
  const invoke = (result, alien) =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./eval.mjs', import.meta.url)), '--fake-llm', 'stack.plan'],
      {
        cwd: root,
        encoding: 'utf8',
        env: {
          ...process.env,
          AI_CONTOUR: 'eu',
          PATH: `${root}:${process.env.PATH ?? ''}`,
          ORGFOLD_TEST_EVAL_REPORT: result
            ? JSON.stringify({ results: { results: [result] } })
            : '',
          ORGFOLD_TEST_ALIEN_REPORT: alien ? JSON.stringify({ results: { results: [alien] } }) : '',
        },
      },
    );
  const validReport = { score: 0.95, success: true, namedScores: { plan_contract: 1 } };
  const good = invoke(validReport);
  assert.equal(good.status, 0, good.stderr);
  const stale = invoke(null);
  assert.equal(stale.status, 1);
  assert.match(stale.stderr, /Promptfoo produced no report/);
  const foreign = invoke(null, validReport);
  assert.equal(foreign.status, 1);
  assert.match(foreign.stderr, /Promptfoo produced no report/);
  const malformed = invoke({ score: 0.95, success: false, namedScores: { plan_contract: 0 } });
  assert.equal(malformed.status, 1);
  assert.match(malformed.stderr, /required assertions failed: plan_contract/);
});
