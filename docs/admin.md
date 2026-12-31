# Operator console

An internal back office at `/admin` (web) and `/api/admin/*` (API) for the operator and support
staff, so nobody has to query the database by hand. Customers never see it: every route answers
403 to anyone who is not an operator, organization owners included. Design and alternatives:
[ADR 0025](adr/0025-operator-console.md).

## Who is an operator

An account is an operator when all of these hold:

- its email is in `OPERATOR_EMAILS` (comma-separated, case-insensitive) and verified;
- it has TOTP two-factor authentication on (Settings -> Security; a passkey alone does not count,
  as for the org 2FA policy in ADR 0017);
- the session used is younger than `OPERATOR_SESSION_MAX_AGE_MINUTES` (default 60).
  After that the console asks to sign in again.

Organization roles (owner, admin, member) have nothing to do with it. An operator is a normal
account that may or may not belong to organizations of its own.

The list is mirrored into the Better Auth admin plugin's `user.role` (`operator` / `user`), which
the plugin needs for impersonation. Access is always decided by the list, never by the role
alone.

## Bootstrap

1. The person signs up like any user and confirms the email address.
2. `pnpm run infra` asks for it at setup (`operators` in the answers file). Otherwise add the
   address to `OPERATOR_EMAILS` in the deployment's env file (`deploy/env/<env>.enc.env`,
   docs/deploy.md) and deploy, or set it in `.env` locally.
3. They turn on TOTP under Settings -> Security and open `/admin` (also in the user menu).

The role is applied at API start, on the operator's first request, and by
`pnpm --filter api operators:sync` (in production:
`docker compose -f compose.prod.yaml exec api node apps/api/src/operators-sync.ts`). Removing an
address takes effect with the next deploy (the list is checked on every request); the sync resets
the account's role to `user`.

## Screens

- **Organizations**: search by name, slug or id; filter by plan, status (active, suspended,
  payment past due) and creation date. Columns: plan, created, members, LLM spend this billing
  period against the limit (per cost currency), last activity (newest `audit_log` row).
- **Organization**: members (name, email, role, 2FA) with "View as"; subscription state with a
  link to the subscription in the payment provider's dashboard (Stripe: `dashboard.stripe.com`,
  `/test` for test keys); seats, projects and LLM spend against the plan's limits; API keys
  (prefix, active/expired, last use; never the key); webhook endpoints (URL without query string,
  enabled or why disabled, failures in a row); rewards to apply (`pending_manual` grants with their
  idempotency key and provider reference: check the provider for the key first, docs/growth.md);
  the latest 50 `audit_log` entries. Opening it
  writes `operator.org.viewed` to that organization's audit log.
- **Users**: search by email, name or id. Email verified, 2FA, organizations, last sign-in (newest
  session created by the user, not by an operator), created.
- **User**: organizations and roles, sign-in methods, passkeys, active sessions (start, expiry,
  IP, device; never tokens; operator views marked), and the operator actions on this account.
- **Team tool access** (ORGFOLD-97): in Stack, find an existing person and choose Member, Admin
  (when supported), or No access for each tool with team SSO enabled. Grafana maps Member to Viewer.
  Operators already have access to every tool. Changing access requires an operator session
  verified with a two-factor code. Team members also need a verified email and two-factor authentication. The platform audit records `operator.staff_tool.grant` and
  `operator.staff_tool.revoke`. Revocation stops new and refreshed tokens. A session the tool
  already opened lasts until the tool expires it.
- **Stack**: every available component of `config/components.json` (its `title`), grouped as
  application, base, product tools and team tools, with how it runs here (on this server,
  connected, not added) and whether it answers now: the database and Redis by a query, S3 by
  `HeadBucket`, an on-box tool by a request to its public address (`install.site`).
  A successful response or a redirect with a destination passes the address check.
  Stack checks on load, every minute and on "Check again".
  Every probe gives up after 3 seconds. A connected database or S3 is checked the same way; mail
  and other connected services say "Not checked here" (`pnpm run infra -- verify` checks them).
  On-box tools are reached at their public address from the API container, so the server must
  reach its own public IP (true on ordinary VPS hosts); "Open" is offered for those tools. The
  company block shows the installation name and mark, the app's address and `MAIL_FROM`. The
  same mark appears on the sign-in page and the operator console.
  **Organization integrations** links to the current organization's settings for tools such as
  [n8n](public-api.md#connect-an-n8n-workflow) when the operator also administers that organization.
  [ORGFOLD-99](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-99/)
  How each component
  runs comes from `STACK_MODES`, which `pnpm run infra` writes (no secrets); a server set up
  before it was added shows a note to run setup (which also deploys the newest release). Component changes still need setup on the management machine.
  "Add" and "Change" offer each mode as a button ("Install on this server", "Connect the existing
  one", "Remove from the stack"), which makes a ready plan of that one action without the agent
  (like a marketplace's Install), and the `pnpm run infra -- add <id>` command as the other way
  (SAASSTARTER-98).
- **Stack, Release** shows the API's running release, using the image digest for a digest-only
  deployment. Enter the environment name to copy the plan, apply and verify commands for its
  saved answers in the management checkout. A source installation builds the checked-out commit. A registry
  installation uses the version selected in those answers. Use the release pipeline for
  CI-managed deployments. During an unsuccessful
  activation, the running release can differ from the last verified release. Use
  `pnpm run deploy -- <environment> --status` and the [deployment runbook](deploy.md) to recover.
  With `console-update` enabled, operators also see the newest stable release and its notes
  as plain text with headings and bullets. GitHub results are cached for five minutes,
  failures for one minute. Approval always checks again. Expand the digests, review
  the installation and confirm the exact update
  with the same recent two-factor sign-in as a plan. The audit action is
  `operator.stack_update.approved`. A changed release or configuration needs a new review.
  The page polls for progress and the final outcome. If the host stops reporting while
  waiting, the page warns you. Unclaimed approval expires after ten minutes. Fix any
  components listed in a refused update before approving again. After a restart reopen
  Stack to resume.
  A lookup failure leaves the command path available. See [setup](setup.md#console-updates).
- **Stack, Backups** lists SSH commands for installations that use the backup overlay.
  Run `pnpm run infra -- backup [environment]` from the management checkout to back up Postgres
  and copy application objects. Run `pnpm run infra -- verify-backup [environment]` to restore
  Postgres to a temporary instance and compare it with the source. See [Backups and restore](backups.md).
  [ORGFOLD-98](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-98/)
- **Stack, Plan a change**: the operator writes what the company needs; the planning agent
  (purpose `stack.plan`, docs/ai/stack.plan.md, worker/stack.py) answers with a reply and a plan
  made only of catalog actions (a component and one of its modes) outside the base: the app, the
  database, S3 and mail change only through `pnpm run infra`. Approving a component plan leaves the server unchanged. To approve a plan, the operator must have signed in within
  the last 10 minutes and completed the second step in that session with an authenticator
  or backup code. If a trusted device skips that step, sign in with an email code in a
  private window and open Stack there. Approval checks that the installed configuration
  still matches the plan and writes `operator.stack_plan.approved`.
  Then `pnpm run infra -- apply <id>` on the admin's machine reads
  the plan over SSH (`apps/api/src/stack-plan.ts` in the API container: SSH is the authorization),
  checks the approval and stack again and shows
  the infrastructure plan. Before making changes it claims that exact approval. The deploy
  checks the configuration and image manifest again after acquiring the installation lock.
  A component plan keeps the installed application images. Only one
  plan can be in Applying at a time, and its connection fields cannot be edited while
  claimed. After component verification, the CLI promotes the release for future rollback
  and marks the plan applied (ORGFOLD-98).
  Configure the model separately through the agents' model settings or `pnpm run infra -- add llm`.
  A failed component check keeps the previous verified release and leaves the local config
  unchanged. Roll back to that release before reusing the approval. After an interruption
  or uncertain deploy failure, the claim stays in Applying.
  Inspect the server and confirm the previous deploy has stopped before you clear it.
  In the deploy directory on the target, run
  `docker compose exec -T api node apps/api/src/stack-plan.ts release <plan-id> <apply-attempt-id>`
  using the attempt ID printed by the original run. Retry the approved plan from the CLI.
  Each action is a card; a `connect` card takes its address and keys on the page (the catalog's
  `connect` fields, except the model's own), the way Lovable and v0 ask for a secret in their
  chats: `PUT /api/admin/stack/plans/:id/connect/:component` (audited
  `operator.stack_plan.connect_entered`) stores plain values and encrypts secrets at once
  (WEBHOOK_ENCRYPTION_KEYS, bound to plan, component and field), and the page shows only a
  secret's last 4 characters; values changed after approval send the plan back to approval. They never reach the agent, and a request that looks like it carries
  a key (known key shapes, a URL with a password) is refused before it does. Apply takes them
  (secrets join the run's secrets, never the answers file, and overrides require new approval) and clears
  them when it marks the plan applied.
  A connect card, and the Add dialog of a component that can be connected, list "No account yet?"
  services with a free or cheap tier (`offers` in config/components.json: name, pricing page, the
  tier in a few words, the day it was checked); `pnpm run infra` prints the same list when you
  choose to connect. Terms drift: `pnpm check:components` warns about an offer checked over 6
  months ago, and the check is redone against the vendor's pricing page. Plans are `stack_plans` rows (not
  tenant data). When both `AI_STACK_PLAN_PROVIDER` and `AI_STACK_PLAN_MODEL` are set, the planner
  uses that pair. Otherwise it uses the model connected in **Stack → Model**. If the worker has
  no model, the submitted request appears in the plan list as **Agent off**. AI calls are audited
  under `STACK_AI_ORG_ID` or an "Operator console" organization the worker makes on first use.
- **Zulip → Stack** ([ORGFOLD-98](https://tasks.aiagentlbs.com/sg/browse/ORGFOLD-98/)).
  In the team's Zulip, add an **Outgoing webhook** bot using the Zulip format and set its endpoint
  to `https://<app-domain>/api/hooks/zulip`. Connect **Team chat (Zulip)** in Stack or run
  `pnpm run infra -- add zulip`. Use the webhook token from the bot's `zuliprc`.
  A mention or direct message returns a link to Stack. The webhook discards the chat text and
  does not give the bot access to the planner or deploy tools. Stack still checks the operator's
  account and approval. `pnpm run infra -- verify` checks the receiver locally. Mention the bot
  from Zulip to confirm delivery. [Zulip outgoing webhooks](https://zulip.com/help/outgoing-webhooks)
- **Connect a model**: Stack is available while model setup is deferred. Its **Model** section
  opens the same form as the setup prompt on `/admin`. Connecting a model from that prompt opens
  Stack. **Skip for now** hides the prompt for the browser session.
  The operator picks a vendor (one card with its logo each: OpenAI,
  Anthropic, Google), then how: a **ChatGPT subscription** ("Sign in with ChatGPT" shows a sign-in
  link and a one-time code; llm-cli runs `codex login --device-auth` on the server and keeps the
  login, refreshed tokens included), a **Claude subscription** (they run `claude setup-token` on
  their computer and paste the token), or an **API key**. A finished sign-in connects at once.
  There is no model picker: the vendor's first `stack.plan` model in the contour is connected
  (`gpt-6.1-sol` for OpenAI, `claude-opus-5-5` for Anthropic); the API accepts another listed
  model, for agents that pick per task later. A vendor appears only when LiteLLM knows its price
  or the row is unmetered (OpenRouter is not listed for that reason). Logins never leave llm-cli; a key is encrypted at once (`platform_ai`, bound to
  `platform/default`, WEBHOOK_ENCRYPTION_KEYS) and only the worker's gateway decrypts it. Each
  change needs a sign-in of the last 10 minutes and writes `operator.ai.connected`,
  `operator.ai.signed_in`, `operator.ai.sign_in_started` or `operator.ai.disconnected`.
  `pnpm run infra -- add llm` still sets a model from the terminal (non-interactive setups).

Support conversations: the Chatwoot integration (docs/support.md) stores no link per user or
organization, so the console shows none. Search Chatwoot's contacts by the user's email or id
(the widget identifier is the user id).

## Actions

Every action needs a reason (3-500 characters). It is stored with the operator's user id, the
action and the target in `audit_log` (`reason` column, action `operator.<name>`), in the same
transaction as the change wherever the change is ours.

| Action                 | API                                                 | Effect                                                                                                                                                                                                                                                                                                                                                                                          | Audit row                                                               |
| ---------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| Suspend organization   | `POST /api/admin/orgs/:id/suspend`                  | Members get `403 organization suspended` on every tenant route and see "This organization is suspended" in the app; they cannot switch to it or change it through Better Auth (`ORG_SUSPENDED`), but can leave it. Its API keys get the same 403. The worker stops its work too (below). Data export/deletion stay allowed. Nothing is deleted or revoked. `operator.org.suspended`, in the org |
| Unsuspend organization | `POST /api/admin/orgs/:id/unsuspend`                | Everything works again.                                                                                                                                                                                                                                                                                                                                                                         | `operator.org.unsuspended`, in the org                                  |
| Adjust limits          | `PATCH /api/admin/orgs/:id/limits`                  | Seats and projects up to the plan's `limitsMax` in `config/plans.json` (`null` = back to the plan's limit), stored in `organization.limit_overrides` and applied by `entitlements()`. The LLM spend limit up to the plan's `llmSpendMax`, only on plans with `llmLimitRaise` and a subscription: the same value an org admin can set, read by the worker's gateway.                             | `operator.limits.changed`, in the org; target lists the changes         |
| Set contract           | `PUT /api/admin/orgs/:id/contract`                  | Puts the organization on a plan with a `manual` contract price (docs/billing.md "Contract"): plan, currency, contract reference and period; a timer, started in the same transaction, marks it past due at the period end. 409 while another provider's subscription is active or past due. Stripe-invoiced contracts are made in the Stripe dashboard instead.                                 | `operator.contract.set`, in the org                                     |
| Mark reward applied    | `POST /api/admin/orgs/:id/rewards/:grantId/applied` | Removes a `pending_manual` reward from "Rewards to apply" (the grant row itself is not rewritten); the reason holds the credit note or invoice reference.                                                                                                                                                                                                                                       | `operator.reward.applied`, in the org; target is the grant id           |
| Revoke sessions        | `POST /api/admin/users/:id/revoke-sessions`         | Deletes all of the user's sessions, signing them out everywhere.                                                                                                                                                                                                                                                                                                                                | `operator.user.sessions_revoked`, in each of the user's orgs            |
| View as user           | `POST /api/admin/users/:id/impersonate`             | See below.                                                                                                                                                                                                                                                                                                                                                                                      | `operator.impersonation.started` / `.ended`, in each of the user's orgs |

Each organization's admins thus find operator actions on their organization and its members in
their own audit log. A user who belongs to no organization (typically one who signed up but has not created or joined one yet)
gets a **platform row** instead: `audit_log.org_id` null, visible to operators only. Policy
`platform_audit` admits only `operator.*` rows, and only from the `app_operator_audit` role
(INSERT on `audit_log` only), which the console switches to for that one insert
(`withPlatformAudit`, packages/db); the app role itself cannot write org-less rows.

User-level actions and their rows share one transaction (`auditUser`, admin-common.ts): revoking
sessions deletes them in it; a change Better Auth or the mailer makes on its own connection runs
inside it, so a failed change writes no row and a failed row rolls the database part back (a
"view as" session Better Auth created is then deleted again).

Reads are logged as structured log lines (`operator listed organizations`, operator id); the
organization page writes its `operator.org.viewed` row.

## View as user (impersonation)

- Better Auth admin plugin `impersonateUser`, called by our route with the reason. It creates a
  session of the user marked `impersonatedBy = <operator id>`, valid for
  `OPERATOR_IMPERSONATION_MINUTES` (default 30, max 240), and keeps the operator's own session in
  a signed `admin_session` cookie. "View as" from an organization page opens that organization.
- **Read-only, no exceptions**: while `impersonatedBy` is set, `requireRole` answers
  `403 read-only while viewing as a user` to every POST/PUT/PATCH/DELETE (as does the global
  hook below), and a Better Auth hook
  (`apps/api/src/operator-guard.ts`) refuses every Better Auth POST (`READ_ONLY`) except sign-out,
  switching organization and stopping. The operator cannot get operator access, open the support
  widget in the user's name (`/api/support/identity` 403), or have their browsing join the user's
  analytics person (the web does not identify while viewing).
- A persistent amber banner shows "Viewing as <name> (<email>). Read-only" with the end time and
  "Stop viewing", which ends the session and returns to the user's page in the console.
- Operators cannot be viewed as (neither by the plugin nor by our route). The user's own
  session list never shows the operator's session.
- The start row records when the session ends by itself (`audit_log.expires_at`, shown as
  "until ..." in the console), so the trail is complete without a cleanup job when the operator
  never presses "Stop viewing"; stopping earlier writes an `operator.impersonation.ended` row.
- The read-only rule is one Fastify hook for every mutating `/api/*` request with a session
  (`apps/api/src/app.ts`), so routes added later are covered too, including the data export and
  deletion routes (`/api/privacy/*`, whose re-auth check also refuses a "view as" session).

## Suspension in the worker

The worker checks `organization.suspended_at` inside each activity, not only when a workflow
starts, so work queued before the suspension stops too (`ensure_org_active`, worker/billing.py):

- project workflows (`fingerprint_project`, `summarize_project`) fail with the non-retryable
  `OrgSuspended`;
- `Gateway.call_llm` refuses every call for the org (no `ai_calls` row, no provider request);
- webhook deliveries are not sent and end as `failed` with error `org_suspended`; the endpoint's
  failure count is untouched. After unsuspending, the organization can replay them.

Data export and deletion (`/api/privacy/*`, DataExportWorkflow / DataDeletionWorkflow) keep
working for a suspended organization: data-subject rights do not end with a suspension (owner
decision, 2026-11-07).

## Data access and the RLS exception

Auth tables (users, sessions, members, organizations, API keys) are not tenant-scoped (ADR 0002)
and are read directly. Tenant tables (subscriptions, `ai_calls` for spend, `audit_log`, projects,
webhook endpoints) are read across organizations through exactly one path, `withOperatorRead`
(`packages/db/src/index.ts`):

- a read-only transaction that switches to the `app_operator_read` role (`SET LOCAL ROLE`);
- that role has `SELECT` only, and an `operator_read` RLS policy (`FOR SELECT ... USING (true)`)
  on every table with RLS, created by `packages/db/src/migrate.ts` (also for tables added later);
- the app role is a member **without inheriting it** (`NOINHERIT`, and `WITH INHERIT FALSE` on
  PostgreSQL 16+), so outside that transaction nothing changes; the API refuses to start if its
  role inherits it (`assertRlsEnforced`);
- only the console routes (`apps/api/src/routes/admin-orgs.ts`, `admin-users.ts`) call it, behind
  `requireOperator`; a test fails if any
  other file calls it or switches roles. Queries inside must filter by organization themselves.

Changes never use it: they run in `withOrg` for the one organization concerned.

## Configuration

| Variable                           | Default              | Meaning                                      |
| ---------------------------------- | -------------------- | -------------------------------------------- |
| `OPERATOR_EMAILS`                  | empty (no operators) | Operator accounts, comma-separated           |
| `OPERATOR_SESSION_MAX_AGE_MINUTES` | 60                   | Max session age for operator routes          |
| `OPERATOR_IMPERSONATION_MINUTES`   | 30                   | Length of a "view as user" session (max 240) |

## Limitations

- The admin and API key plugins' HTTP endpoints answer 404 for every URL spelling (`//`,
  percent-encoding): app.ts closes the paths, and a Better Auth hook refuses any request its router
  resolves to them (`operator-guard.ts`).
- A member whose session no longer has the suspended organization active cannot switch back to it,
  so an owner who left it can request the organization's export/deletion only from a session that
  still has it active (see docs/TODO.md).
- "Last sign-in" comes from existing sessions; deleted or expired sessions are not counted.
- The organization list computes LLM spend per row (one index range scan each, at most 100 rows
  per page); a rollup would be needed for very large pages.
