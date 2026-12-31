# AI system card: stack.plan

- Owner (team, contact): <deployer: platform administrator, contact>
- Role under the AI Act (provider / deployer) and reasoning: deployer of a general-purpose model
  for an internal administration tool.
- Risk class and reasoning: minimal. It drafts a change to the company's own software stack for
  an administrator; it makes no decision about a person and changes nothing by itself. The
  `/ai-transparency` page still lists it.
- Intended purpose and users: operators (docs/admin.md). Turn a request ("we need a CRM") into a
  plan of catalog actions (`config/components.json`) and a reply. The planner handles the parts
  it can, explains what is missing and directs operators to the cards for connection details.
- Out of scope / must not be used for: running anything, choosing secrets, acting on a team chat
  request (the team chat only links to the console).
- Contours and models: `stack.plan` in `config/ai-models.json`; selected by
  `AI_STACK_PLAN_PROVIDER` / `AI_STACK_PLAN_MODEL` (unset: off); `pnpm run infra` sets them to the
  model chosen at setup (subscription or API key, docs/setup.md).
- Prompt template id and current version: `stack.plan/system` v2 (`prompts/`, pinned in
  `prompts/lock.json`).
- Input data and legal basis: the operator's request, the catalog including public provider offers,
  and how each component runs now (`STACK_MODES`, no secrets). Base services with offers have
  empty mode lists so the planner can recommend a provider without proposing a base change.
  Basis: running the service. [ORGFOLD-103](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-103/)
- Output and where it is shown; how it is labeled: a reply and a list of actions on the Stack
  page under "Plan a change". An action outside the catalog, an unsupported mode, an action on
  the base (core, database, S3, mail), or conflicting modes for one component rejects the entire
  draft. The reply must be a single JSON object with unique keys. Duplicate actions and
  settings already in effect are omitted. The golden evaluation uses the worker's parser
  and requires every response to meet this contract (`worker/stack_draft.py`).
  [ORGFOLD-98](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-98/)
- Human oversight: an operator approves the plan with a sign-in of the last 10 minutes (email
  code and TOTP); `pnpm run infra -- apply <id>` on their machine checks it again (approved, same
  `STACK_MODES`, catalog actions only), shows the infrastructure plan and asks before it runs it
  once. Only the management CLI applies component plans. The host timer in ADR 0034 can update official releases only.
- Known limitations and failure modes: a plan that does more or less than asked, a wrong memory
  figure in the reply, a missed dependency (infra's own validation refuses an install whose
  `requires` is not met). Only the infra CLI reads total server RAM and
  checks the 90% threshold. The planner knows per-install estimates only. Unparsable output
  shows "No plan". Checked with unit tests (fake model) and the golden set `evals/stack.plan/`
  (judge `prompts/judge/stack.plan.v2.md`).
- Logging: one `ai_calls` row per call under `STACK_AI_ORG_ID`, or the "Operator console"
  organization the worker makes on first use when it is empty (`actor_id` = the operator); the
  approval is an `operator.stack_plan.approved` platform audit row; content in the
  `AI_CONTENT_BUCKET` S3 objects for `AI_CONTENT_RETENTION_DAYS`.
- How affected people can contest a result: not applicable (no person is affected); operators
  discard a plan by not approving it.
- DPIA / FRIA references, registration number if any: <deployer>
- Last reviewed (date, by): 2026-11-15, initial version with the feature
