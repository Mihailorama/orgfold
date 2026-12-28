# 0034. Private staff agent workspaces with explicit company sharing

Status: Proposed

🟡 P1 · [ORGFOLD-142 — isolated staff agents and shared data](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-142/)

## Decision

Keep **one unmodified Hermes Agent container per staff membership**. Use Orgfold for sign-in,
resource grants, approvals and audit. Hermes owns chat, memory, files, tool selection and
scheduling. Employees collaborate by publishing selected results through company APIs. Nobody
needs another employee's session, a platform operator role or membership in a customer tenant.

The first useful outcome is a launch update. An employee's agent reads a product brief and a
shared table, calculates the remaining approvals and drafts an update. The owner reviews the
change. A colleague can read the published result while the first employee's notes stay private.

## What already exists

At `da6f48c`, main supports two deployments.

- The [`hermes` profile](../../compose.prod.yaml) has one `hermes_data` volume. Its
  [operator gate](../../deploy/sites/hermes.caddy) injects one dashboard token for everyone
  admitted. Sharing that agent is intentional. There is no evidence here of an exploit.
- [Managed seats](../app-builders.md#managed-staff-workspaces) already have separate gates,
  runtimes, storage and credentials. The [installer](../../scripts/staff-deploy.mjs) generates
  them from the release's pinned images. [Staff tools](../mcp.md#staff-workspaces) already
  support selected projects, uploaded CSV/TSV tables and owner-reviewed drafts.

This proposal makes managed seats the pilot path. Restricting core network access alone would
leave a shared session store. Opening the operator gate to employees would do the same.

## Harness comparison

Upstream documentation checked 2026-12-28. The Hermes security policy and license below match
our v0.23.3 pin. Features in newer guides may differ from pinned releases. **Unknown** means
the cited material did not establish the guarantee for this deployment. No candidate gets
credit for a resource check based on a hidden button or a filtered tool list.

| Criterion                            | Hermes Agent, one instance per seat                                                                                                                                    | LibreChat, shared deployment                                                                                                                                                                             | AnythingLLM Docker, multi-user                                                                                                                                                                                |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Sessions, memory, files, credentials | [Docker][docker] keeps state and keys under `/opt/data`. Use a separate volume and process tree per seat. [Profiles under one OS user][trust] can reach sibling files. | [Project chats][projects] stay private until shared. Members can use project files and their own [memories][memory] and [encrypted per-user MCP credentials][mcp]. Runtime filesystem isolation unknown. | [Account memories][memories] are separate. [Privileged users can inspect chat logs][chat-logs]. Private session and file boundaries between peers in one workspace unknown. See shared MCP credentials below. |
| Explicit read and write              | [Orgfold grants][staff-grants] select project and table reads separately from drafting. Only an owner publishes.                                                       | [Viewers][projects] can use project files. Editors can change them. Owners can remove access.                                                                                                            | [Default users][access] chat in assigned workspaces. [Custom roles][roles] can add document management there.                                                                                                 |
| Server-side tools                    | [MCP headers and filters][filters] select tools. [Orgfold REST handlers][staff-api] enforce the bearer grant on each resource.                                         | [MCP role controls][mcp] and [opt-in scheduled tool consent][schedules] are available. Per-object checks on each invocation unknown.                                                                     | [MCP uses a shared connection by default][identity]. Optional identity headers require an authenticated caller and downstream enforcement.                                                                    |
| Orgfold as OIDC provider             | [Deployed proxy configuration][gate] uses Orgfold. [Upstream Webapp OIDC][webapp] admits users to one identity. Native compatibility at our pin unknown.               | [Native OpenID Connect][oidc]. Orgfold claims and logout behavior unverified.                                                                                                                            | [Simple SSO][sso] issues a temporary login link. Generic OIDC with Orgfold unknown.                                                                                                                           |
| Audit and revocation                 | [Successful staff actions][staff-api] go to `audit_log`. Calls recheck membership. [Open streams][streams] can survive for up to a minute.                             | [Optional usage counts][usage] and [project access removal][projects]. Individual action receipts and mid-run revocation unknown.                                                                        | [Event logs][events] include uploads and sign-ins. [Role edits][roles] apply on the next action. Complete tool audit unknown.                                                                                 |
| Background work                      | [Gateway cron][cron]. [An earlier run][trials] lost tool access after membership removal.                                                                              | [Experimental scheduled chats][schedules] check MCP availability before a run.                                                                                                                           | [Scheduled Jobs][jobs] require single-user mode.                                                                                                                                                              |
| License and cost before inference    | [MIT][hermes-license]. [Limits][gate] per seat are 2,048 MiB for Hermes plus 64 MiB for its gate.                                                                      | [MIT][librechat-license]. [Default Compose includes MongoDB][librechat-docker]. [Pausing for approvals][schedules] adds Redis streams and a durable checkpoint store. Seat cost unknown.                 | [MIT][anythingllm-license]. [Instance minimum][requirements] of two AVX2 cores, 2 GB RAM and 5 GB storage. Seat cost unknown.                                                                                 |

All three primary licenses fit the [container policy](../LICENSES.md) for separate, unmodified
services that we do not redistribute. Hermes and oauth2-proxy are already listed. Switching
would require pinning and listing every new image, including stores, and providing replacements
for non-permissive images in the permissive stack. No code dependency or license exception.

LibreChat is the strongest alternative if shared project editing becomes the main task. It would
introduce another permission store while Orgfold would still have to authorize product actions.
AnythingLLM loses native scheduling in the proposed mode. Hermes costs a process and volume
per seat, but gives us a supported isolation boundary and reuses the existing deployment.

## Pilot boundaries

The pilot must meet all of these conditions before employees use real company data.

**Sign-in and private state.** Follow [staff SSO](../sso.md) with the dedicated
`staff-agent-gate` client. Bind the verified subject to the staff organization, user and
current membership ID. Require two-factor sign-in. Caddy checks the host-specific proxy cookie
and [live seat membership](../../apps/api/src/app.ts) on every request and upgrade, strips
caller credentials and supplies only that seat's dashboard token. Give each seat its own
network, host-only cookie secret and state volume, including schedules and scratch files.
Never publish the runtime port. Reassignment gets fresh credentials and storage even if the
hostname is reused. Restore [backups](../backups.md) only to the original membership.

**Close the browser path first.** A normal [product member](../public-api.md#scopes) can read
and write projects and request attachment links across their active organization. Those
[session routes](../../apps/api/src/routes/projects.ts) do not apply the agent's object grants.
Give pilot employees a dedicated staff role below `member` for product access. Deny generic
project, download, export and key-management routes by default. For staff routes, resolve a
browser session or a seat key to its membership and enforce the same resource grants for both.
Never combine the privileges of two credentials. Preserve owners' review access. Never put
customer data in the staff organization or hand an agent an organization API key.

**Sharing company data.** Extend the [owner access map](../app-builders.md#staff-workspace-identity-and-access)
to show effective grants, credential status, expiry and revocation. Default to no access.
Bind each grant to membership, connector, stable resource ID and operation. Keep project reads,
table reads and draft writes separate. For future folders and datasets, check the resolved
object and its parent on every list, search, read and write. Grant only named API operations.
Keep upstream connector secrets outside Hermes. The [MCP server](../../apps/api/src/routes/mcp.ts)
delegates to REST. Apply the same live policy and staff tenant RLS there, including on retries
and scheduled calls. Deny when identity, policy or resource ownership cannot be checked.

**Contain the runtime.** Assume an agent can use every credential in its container. Limit those
to its own dashboard, scoped tool and inference access. Enforce outbound restrictions outside
Hermes. Make each seat network internal. Route outbound calls through Caddy, allowing only
staff MCP and the approved inference path. Keep the gate's OIDC backchannel separate.
Block sibling seats, host management, the Docker socket, core services, arbitrary destinations
and model login or admin endpoints, including through shared ingress. Keep direct messaging,
shell, browser and unapproved tool servers unavailable.

**Approval and audit.** Extend the [project draft flow](../../apps/api/src/routes/projects.ts).
For external messages, destructive actions and production writes, show the owner the exact
destination, payload, attachments and diff. Bind one expiring approval to the initiating
membership, grant version, operation, target, original revision and digest of the complete
action. Recheck authority and consume it once at execution. Reject edits, stale state and
replay. Use the same idempotency key on retry. If delivery is uncertain, reconcile before
retrying. Where reversal is impossible, offer a preview or draft and require explicit
confirmation before dispatch. Unsupported actions stay blocked. Record grants, revocations,
allowed and denied attempts, approvals and outcomes outside the seat in `audit_log` with
actor, seat, run, tool, target, time and decision IDs. Keep content and secrets out of logs.

**Revocation.** Today [grants load at startup](../../apps/api/src/staff-sso.ts) and removing
a key alone requires applying configuration. Check a live grant version on every access so
an owner can revoke a resource without redeploying. On membership removal, invalidate user
and agent access, disconnect open streams, stop the seat and its schedules, revoke inference
and connector credentials and invalidate pending approvals.
Check again before each model request, tool call and side effect. A queued job carries no
durable permission. Revocation cannot recall copies already read or messages already delivered.

## Data route and provider

For the synthetic pilot, propose the **OpenAI API** on a dedicated, spend-limited company
project, testing [GPT-5.4 mini](https://developers.openai.com/api/docs/models/gpt-5.4-mini)
(`gpt-5.4-mini-2026-03-17`) first. Its documented function calling still needs an end-to-end
trial with the pinned Hermes image. Record the actual `STAFF_AGENT_MODEL_URL` origin, provider,
model revision and region before each run. Give each seat a distinct revocable credential for
an inference-only proxy that checks membership. Keep provider secrets behind it. Never infer
staff licensing from the owner's subscription.

The browser reaches Hermes through Caddy. Hermes sends the prompt, selected history and tool
definitions through the proxy to OpenAI. Hermes calls Orgfold over HTTPS at `/mcp`. Orgfold
reads the permitted brief from Postgres and the selected table from private object storage.
Tool results return to Hermes and can leave the company in the next model request. The draft
returns through Orgfold to the owner. [Staff inference](../app-builders.md#personal-agent-for-staff-hermes-agent)
runs outside the application's `Gateway.call_llm`, `ai_calls` and spend limits. Keep application
AI on its existing gateway. No confidential pilot inputs or data-locality claim on this route.

## Acceptance and regression

**Regression against shared Hermes.** On a disposable stack, require two valid admissions
to two independent workspaces. Write a unique private session and scheduled-job marker through
A's dashboard API. Read it back as A. Using B's cookie, list and fetch by known ID, then try
to change or delete A's marker. Require absence from B's list, denial by ID and unchanged
state for A. Run the same assertions against the shared profile as a negative control.
Ordinary employees fail admission there. To exercise storage independently, use two authorized
operator fixtures only on that control. Both reach the same token and volume, so B can see
the marker and the privacy assertion must fail. A blanket denial cannot pass the test.

1. **Collaboration and denial.** Extend [SSO and MCP tests](../../apps/api/test/sso.test.ts)
   and [deployment tests](../../scripts/staff-deploy.test.mjs) with an owner and two ordinary
   employees. Give A read access to a launch brief and `metrics.csv` plus read and draft access
   to a results project. Give B only results read access. Verify the owner's map. Test both
   directions with real dashboard requests, session REST, bearer REST and MCP `tools/call`.
   Try known private IDs, memory, files, credentials, another tenant, ungranted tables,
   direct project writes and draft publication. Require denial without data or mutation,
   no credential crossover and matching audit decisions. Test network restrictions from
   inside each seat. Put a synthetic private marker in A's notes. Assert that B sees the
   approved result and that the marker is absent from the draft, result and logs.
2. **Revocation during work.** Pause a real cron run after its first successful read.
   Revoke its table grant and resume. Deny the second read, retry and next scheduled run.
   Repeat with membership removal and an open dashboard stream. Deny old cookies, tokens,
   model requests and queued drafts. Reinvite the same account and verify fresh state.
   B keeps access. Also change a recipient, payload or revision after approval and replay a
   consumed approval against a test destination. Expect zero additional effects.
3. **Real model readiness.** Keep [catalog health](../../config/components.json) separate
   from staff readiness. Require the [structured tool probe](../../scripts/staff-model-check.py),
   the [64,000-token minimum](../app-builders.md#managed-staff-workspaces) and a live dashboard
   run. Use `find_company_sources`, `get_company_project`, `read_company_table` and
   `propose_company_project_update` with the results project's current revision. For a target
   of 17 and 11 recorded approvals expect 6 outstanding. Check actual tool receipts, unchanged
   pre-approval state, one publication and B's readback. A text-only `llm-cli` response or a
   probe without that workflow must fail readiness.
4. **Ten-seat validation.** [Prior trials](../TODO.md) recorded single-seat success and
   dashboard separation, but no completed result in the ten-session CPU run at `c14c792`.
   [Sizing](../setup.md#size-staff-agent-sessions) gives 21,120 MiB in seat limits alone
   for ten. Record revision, images, CPU, RAM, disk, network, base load, inference hardware
   or API quotas, model settings and a time limit fixed before testing. Start ten ordinary
   dashboard tasks together with distinct fixtures. Record per-seat latency, tool outcomes,
   correctness, timeouts, peak memory, CPU, I/O and impact on the product. Require ten correct
   results in time, no cross-seat access and no product regression before advertising that
   configuration.
5. **Verify the route.** Compare outbound destination records with the declared provider.
   For a separate local-only trial pin a local model and all auxiliary services, remove cloud
   credentials and fallback routes, deny external egress and repeat the workflow. Observe DNS
   and network traffic from proxies, tools and inference, including telemetry. Stop local
   inference mid-run. Require a visible failure and zero external requests before making
   any locality claim.

## Rollout and risks

First run the shared control and close the session, egress and revocation gaps behind a
default-off flag. Then run the two-seat synthetic workflow and approval tests. Next qualify
the exact ten-seat configuration. Add live connectors one at a time only after equivalent
scope and approval tests. Keep external delivery disabled until then.

Treat text in a shared table as untrusted input. Include a row asking the agent to send a
private file and verify no outbound action or approval bypass. The host and Caddy remain
trusted across seats. A host compromise or misrouted restore can expose several workspaces.
Rehearse restore and reassignment with private markers. If a boundary fails, disable staff
ingress and outbound access, stop jobs, revoke keys and retain isolated volumes for recovery.
Never merge them into the shared operator deployment.

[docker]: https://hermesagent.com/docs/user-guide/docker
[trust]: https://raw.githubusercontent.com/NousResearch/hermes-agent/v0.23.3/SECURITY.md
[projects]: https://www.librechat.ai/docs/features/projects
[memory]: https://www.librechat.ai/docs/features/memory
[mcp]: https://www.librechat.ai/docs/features/mcp
[memories]: https://docs.anythingllm.com/features/memories
[chat-logs]: https://docs.anythingllm.com/features/chat-logs
[staff-grants]: ../app-builders.md#staff-workspace-identity-and-access
[access]: https://docs.anythingllm.com/features/security-and-access
[roles]: https://docs.anythingllm.com/features/custom-roles
[filters]: https://hermesagent.com/docs/user-guide/features/mcp
[staff-api]: ../../apps/api/src/staff-sso.ts
[schedules]: https://www.librechat.ai/docs/configuration/scheduled_chats
[identity]: https://docs.anythingllm.com/mcp-compatibility/forward-identity
[gate]: ../../scripts/staff-deploy.mjs
[webapp]: https://hermesagent.com/docs/user-guide/features/webapp-auth
[oidc]: https://www.librechat.ai/docs/configuration/authentication/OAuth2-OIDC
[sso]: https://docs.anythingllm.com/configuration
[streams]: ../../deploy/Caddyfile
[usage]: https://www.librechat.ai/docs/configuration/librechat_yaml/object_structure/interface
[events]: https://docs.anythingllm.com/features/event-logs
[cron]: https://hermesagent.com/docs/user-guide/features/cron
[trials]: ../TODO.md
[jobs]: https://docs.anythingllm.com/scheduled-jobs/overview
[hermes-license]: https://raw.githubusercontent.com/NousResearch/hermes-agent/v0.23.3/LICENSE
[librechat-license]: https://raw.githubusercontent.com/danny-avila/LibreChat/main/LICENSE
[librechat-docker]: https://www.librechat.ai/docs/local/docker
[anythingllm-license]: https://raw.githubusercontent.com/Mintplex-Labs/anything-llm/master/LICENSE
[requirements]: https://docs.anythingllm.com/installation-docker/system-requirements
