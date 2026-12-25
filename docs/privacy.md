# Privacy: data map, export, deletion, retention

What personal data the app stores where, how a user or an organization owner exports or deletes
it, what each external tool supports, and which retention dates are enforced. Design:
[ADR 0022](adr/0022-data-subject-rights.md). Code: `apps/api/src/routes/privacy.ts` (requests),
`services/worker-py/worker/privacy.py` (the work), `worker/workflows.py` (the workflows).

This is engineering documentation, not legal advice. Legal bases below are generic notes; the
operator of a deployment decides them, writes the privacy notice and signs the processor
agreements with the tools it configures.

## Roles

- **Account data** (user, sign-in methods, sessions): the operator is the controller.
- **Tenant data** (projects, files, webhooks, AI calls of an organization): the customer
  organization is the controller, the operator its processor. That is why erasing a user does
  not delete the files they uploaded to an organization (it unlinks them), while deleting the
  organization does.

## Data map

### Our database (Postgres)

| Table                                                      | Personal data                                                                                                                                                           | Export (user / org)                                                   | User deletion                                                       | Organization deletion                                          | Generic legal basis note                                                            |
| ---------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| `user`                                                     | name, email, image; referral code until used; accepted terms/privacy versions and time, age confirmation time, marketing opt-in and time, mail language (docs/legal.md) | yes / members' name+email                                             | deleted                                                             | kept (members keep their accounts)                             | contract; legal obligation for the acceptance record; consent for marketing email   |
| `account`                                                  | provider account ids (no passwords since migration 0014)                                                                                                                | yes, without password hash and tokens / -                             | deleted (cascade)                                                   | -                                                              | contract                                                                            |
| `session`                                                  | IP, user agent                                                                                                                                                          | yes, without the token / -                                            | deleted first (signed out everywhere)                               | active organization cleared                                    | contract, security                                                                  |
| `member`                                                   | user id, role                                                                                                                                                           | yes / yes                                                             | deleted (cascade)                                                   | deleted                                                        | contract                                                                            |
| `invitation`                                               | invitee email, inviter id                                                                                                                                               | sent by or addressed to the user / yes                                | sent: cascade; pending ones addressed to them: deleted              | deleted                                                        | contract                                                                            |
| `two_factor`, `passkey`                                    | second-factor secrets, public keys                                                                                                                                      | metadata only (no secret, codes or public key) / -                    | deleted (cascade)                                                   | -                                                              | security                                                                            |
| `oauth_*`, `jwks` (staff SSO, docs/sso.md)                 | staff user and session ids, granted scopes; tokens hashed                                                                                                               | - / -                                                                 | deleted (cascade)                                                   | -                                                              | security                                                                            |
| `verification`                                             | email, user id; sign-in codes (encrypted, 5 min)                                                                                                                        | - / -                                                                 | rows naming the email or user id deleted                            | -                                                              | contract                                                                            |
| `apikey`                                                   | none (organization-owned, hash only)                                                                                                                                    | - / metadata without hash                                             | -                                                                   | deleted (revoked)                                              | contract                                                                            |
| `organization`                                             | name, slug, logo, operator's `suspend_reason`; referral code, referring org                                                                                             | - / yes                                                               | -                                                                   | anonymised now, deleted after the record period                | contract                                                                            |
| `projects`                                                 | free text; `reviewed_by`                                                                                                                                                | reviewed by the user / yes                                            | `reviewed_by` cleared                                               | deleted                                                        | contract (customer's data)                                                          |
| `attachments` + S3 objects                                 | file contents; `created_by`                                                                                                                                             | uploaded by the user, with bytes / all, with bytes                    | `created_by` cleared, files stay (organization data)                | rows and objects deleted                                       | contract (customer's data)                                                          |
| `staff_project_drafts`                                     | proposed and previous project descriptions; author ID; grant digest excluded from exports                                                                               | metadata for drafts authored by the user / draft content and metadata | authored drafts deleted, published project content stays            | deleted with projects                                          | contract (customer's data)                                                          |
| `ai_calls` (+ S3 request/response content)                 | `actor_id`; content can hold anything users typed                                                                                                                       | the user's calls with content / all with content                      | **row kept** (append-only AI Act record), content deleted           | content deleted; rows kept for the record period, then deleted | legal obligation (record-keeping, Art. 12/26(6)) for the row; content per retention |
| `audit_log`                                                | `actor_id`, IP, operator `reason` (docs/admin.md)                                                                                                                       | the user's rows / all                                                 | **row kept** (accountability), IP cleared                           | IP cleared; kept for the record period, then deleted           | legitimate interest (security, accountability)                                      |
| `webhook_endpoints`, `_events`, `_deliveries`, `_attempts` | event payloads (project data), endpoint URLs                                                                                                                            | - / yes, without signing secrets                                      | -                                                                   | endpoints disabled first, then all deleted                     | contract                                                                            |
| `mcp_servers`                                              | server URLs; auth header value (encrypted)                                                                                                                              | - / yes, without the auth header value                                | -                                                                   | deleted                                                        | contract                                                                            |
| `subscriptions`                                            | none (provider customer/subscription ids)                                                                                                                               | - / yes                                                               | -                                                                   | renewal stopped at request, row deleted                        | contract                                                                            |
| `reward_grants`                                            | ids only (subject: the invited user's id)                                                                                                                               | rows where they are the subject / yes                                 | **row kept** (random id; the org's billing record)                  | kept until the organization row is deleted (cascade)           | contract                                                                            |
| `telegram_support_users`                                   | Telegram user id, topic id, linked user id                                                                                                                              | the user's (linked) rows / -                                          | deleted (cascade); the topic stays in your Telegram group (below)   | -                                                              | legitimate interest (answering support requests)                                    |
| `telegram_support_links`                                   | none (signatures of used deep links)                                                                                                                                    | - / -                                                                 | - (pruned after 20 minutes)                                         | -                                                              | security                                                                            |
| `usage_counters`                                           | none (API-key requests per org and hour)                                                                                                                                | - / yes                                                               | -                                                                   | deleted with the organization                                  | contract                                                                            |
| `privacy_requests`                                         | ids only                                                                                                                                                                | the user's / the organization's                                       | **kept** as the record of the request (report has no personal data) | **kept**                                                       | legal obligation (demonstrating compliance)                                         |
| `staff_tool_grants`                                        | tools and roles a person can use                                                                                                                                        | yes / -                                                               | deleted (cascade)                                                   | -                                                              | security                                                                            |

Referrals through Dub Partners (docs/growth.md, `DUB_API_KEY`): the admin's email and the
organization's name and id go to Dub when the referral page is opened (its partner record), and
organization ids with payment amounts as leads and sales. Delete the partner in Dub on erasure; Dub
is not among the tools the deletion workflow reaches.

`ai_calls.actor_id` and `audit_log.actor_id` keep a random user id after erasure. The user row
that linked it to a person is gone, and so are the person's records in the tools below, so the id
no longer identifies anyone through our systems.

### Object storage (S3)

- `S3_BUCKET` (`attachments`): uploads under `<org>/<project>/<attachment>`, data exports under
  `privacy-exports/<request>.zip`, booking webhooks (attendee name and email) under
  `crm-bookings/<day>/<hash>.json` until the CRM sync has used them (at most
  `BOOKING_PAYLOAD_DAYS`, default 7).
- `AI_CONTENT_BUCKET` (`ai-calls`): LLM request/response JSON under
  `<org>/<yyyy>/<mm>/<dd>/<call>/{request,response}.json` (ADR 0008).

### Elsewhere in our stack

- **Temporal history**: workflow arguments hold ids, plus the recipient address and rendered body
  of transactional mails (incl. the export-ready mail) and, for a user deletion, the GA4 client id.
  Kept for the namespace retention period (docs/TODO.md, "Mailed links live in Temporal history").
- **Telegram (lite support, docs/support.md)**: users' messages and the team's answers live in
  the user's chat with the bot and in their topic of your support group, not with us. A deletion
  removes the mapping row; delete the user's topic in the group by hand (the topic link is in any
  tracker item filed from it). Telegram users who never linked an app account can only be found by
  their topic. Temporal history holds message ids and the linked user id; a `/bug` / `/feature`
  title waits in S3 (`tracker-inbox/`, deleted after filing, leftovers after a day).
- **Logs and traces** (Loki, Jaeger/Langfuse): ids and counts only by rule (AGENTS.md
  "Observability"); no content, no addresses.
- **Mail provider**: delivery logs with recipient addresses, under the provider's retention.
- **Backups** (docs/backups.md, when the backup overlay runs): deleted rows stay in the Postgres
  backups until they expire (`BACKUP_RETENTION_FULL` weekly fulls, default 4) and deleted objects in
  the object vault for `BACKUP_OBJECTS_RETENTION_DAYS` (30). They are not restored into production
  except for disaster recovery; after a restore, re-run the deletions completed since the backup
  (their `privacy_requests` rows say which).

## Export ("Download my data")

1. Settings, Privacy: "Download my data" (`POST /api/privacy/user/export`) or, for an owner,
   "Download all data" (`POST /api/privacy/org/export`). One export per subject per
   `PRIVACY_EXPORT_INTERVAL_HOURS` (default 24, then 429), plus 10 requests per minute per route.
   Audit-logged in each of the user's organizations (`privacy.export_requested`) or as
   `POST /api/privacy/org/export` in the organization.
2. `DataExportWorkflow` (`privacy-export-<request>`) builds one ZIP:
   `README.md` (every source and its outcome), `db/<table>.json`, `files/attachments/...`,
   `files/ai-content/...` and `tools/<tool>.json` for each configured tool that can export.
   Secrets are never exported (password hashes, session tokens, 2FA secrets, key hashes,
   webhook signing secrets). A tool that keeps failing is listed as failed in the README on the
   last attempt rather than blocking the export.
3. The ZIP goes to `S3_BUCKET`, the request becomes `completed`, and the worker mails the
   requester a link to the privacy page. Downloading there mints a presigned URL valid for 5
   minutes, per click, for the signed-in subject only. The ZIP is deleted after
   `PRIVACY_EXPORT_TTL_DAYS` (default 7).

## Deletion

1. Settings, Privacy: "Delete your account" (`POST /api/privacy/user/deletion`) or, for an owner,
   "Delete this organization" (`POST /api/privacy/org/deletion`). Needs a sign-in from the last
   10 minutes (else 403 "sign in again to confirm this request"). A user who is the only owner of
   an organization gets 409 until they hand it over or delete it. One open deletion per subject.
2. The request is `scheduled` for `now + PRIVACY_DELETION_GRACE_DAYS` (default 14; 0 = at once).
   Until then `POST /api/privacy/{user|org}/requests/<id>/cancel` cancels it (audit-logged) and
   nothing is touched.
3. `DataDeletionWorkflow` (`privacy-deletion-<request>`) then runs each step as its own retried,
   idempotent activity and records the outcome in the request's `report`:
   - user: `sessions`, `posthog`, `langfuse`, `chatwoot`, `ga4`, `storage`, `database`;
   - organization: `access` (API keys revoked, invitations withdrawn), `webhooks` (disabled),
     `billing`, `langfuse`, `storage`, `database`.
     The report also lists the tools that hold nothing per person, with the reason. Each entry is
     `{status: done | skipped | not_supported | failed, detail, counts}`; it carries no personal
     data and stays as the audit record.
4. A deleted organization's anonymised row, `ai_calls` and `audit_log` are deleted by the
   retention schedule after `PRIVACY_ORG_RECORDS_DAYS` (default 180).

Billing (docs/billing.md): requesting an organization deletion stops renewal with the provider
right away (`BillingProvider.cancel`, renewal ends with the paid period); cancelling the deletion
does not resume it. At execution the `billing` step checks that nothing renews any more (a new
subscription during the grace period is reported as `failed`) and deletes our `subscriptions` row.
Invoices and payments stay with the provider under its own retention.

## Per-tool support

Checked against each vendor's documentation or source on 2026-11-07. "Skipped" = not configured
on the deployment (its settings are empty); it is still listed in the report.

| Tool               | What it holds per person here                                                                                                                                                                                                       | Export                                                                                                                         | Deletion                                                                                                                                                                                   | Worker settings                                                      |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------- |
| PostHog            | person (distinct id = user id, after consent), events, recordings, survey responses (the NPS follow-up is free text, so it can hold personal data tied to the person); worker `$ai_generation` events (metadata only, privacy mode) | `GET /api/projects/:id/persons/?distinct_id=` + HogQL `POST /api/projects/:id/query/` (up to 50 000 events)                    | `POST /api/projects/:id/persons/bulk_delete/` `{distinct_ids, delete_events, delete_recordings}`; events are deleted by PostHog's batch job (weekly on Cloud), not at once                 | `POSTHOG_APP_HOST`, `POSTHOG_PROJECT_ID`, `POSTHOG_PERSONAL_API_KEY` |
| Langfuse           | traces of the person's AI calls (metadata, no content), thumbs scores                                                                                                                                                               | `GET /api/public/v2/observations?traceId=` (and `?userId=`), `GET /api/public/v3/scores?traceId=`                              | `DELETE /api/public/traces` `{traceIds}` (observations and scores go with them, usually within 15 minutes)                                                                                 | `LANGFUSE_HOST`, `LANGFUSE_PUBLIC_KEY`, `LANGFUSE_SECRET_KEY`        |
| Chatwoot           | contact (identifier = user id, name, email), conversations, messages                                                                                                                                                                | `GET .../contacts/search?q=` (exact identifier match kept), `.../contacts/:id/conversations`, `.../conversations/:id/messages` | `DELETE /api/v1/accounts/:id/contacts/:id` (administrator token; conversations and messages are removed asynchronously; 422 while the contact is online, retried)                          | `CHATWOOT_URL`, `CHATWOOT_ACCOUNT_ID`, `CHATWOOT_ADMIN_API_TOKEN`    |
| GA4                | events under a browser client id (no user id is sent)                                                                                                                                                                               | not supported: no per-user export API (raw events only through a BigQuery export)                                              | Admin API `POST /v1alpha/properties/:id:submitUserDeletion` `{clientId}` for the browser the deletion was requested from (gtag `client_id`, else the `_ga` cookie); other browsers stay    | `GA4_PROPERTY_ID`, `GA4_SERVICE_ACCOUNT_JSON`                        |
| GlitchTip / Sentry | nothing: events are scrubbed of user, request and extra data                                                                                                                                                                        | not needed (nothing per person); Sentry could filter by `user.id`, but we never send one                                       | not supported by the APIs (issue-level deletion only); retention: GlitchTip `GLITCHTIP_RETENTION_DAYS` (`GLITCHTIP_MAX_EVENT_LIFE_DAYS` before 7.0), default 90; Sentry 30/90 days by plan | -                                                                    |
| Umami              | nothing linkable: cookieless, sessions are hashes with a monthly salt, no `umami.identify`                                                                                                                                          | not applicable                                                                                                                 | not applicable (`DELETE /api/websites/:id/sessions/:id` exists, but no session maps to a user)                                                                                             | -                                                                    |
| Formbricks         | only when connected: responses, with the page URL (route ids included); with an Enterprise license a contact (`userId` = user id, attribute `orgId`)                                                                                | not automated: Formbricks Management API or UI                                                                                 | not automated: delete the contact (and its responses) in Formbricks; listed in docs/TODO.md                                                                                                | -                                                                    |
| Twenty (CRM)       | person (`appUserId` = user id, name, email), company + deal (`appOrgId`), notes the sync wrote (`appEventId`)                                                                                                                       | REST `GET /rest/people?filter=appUserId[eq]:...` (org: companies, opportunities by `appOrgId`), their note targets and notes   | REST `DELETE /rest/<object>/:id?soft_delete=false`: Twenty's destroy, a hard delete (the UI's "Delete" is soft); notes the sync wrote first, then deal, person or company                  | `TWENTY_API_URL`, `TWENTY_API_KEY` (same as the sync)                |

**Twenty** ([docs/crm.md](crm.md)): what stays after a deletion is what people wrote in the CRM
themselves. Notes a salesperson added on the person (no `appEventId`) are not deleted, they lose
their link to the destroyed person; Twenty's own record history (timeline activities, audit logs
of edits) was not checked and may still name the person. A person matched by a typed email only
(a booking or an unverified chat, no `appUserId`) is a lead, not one of our users, and is not found
by a user's deletion: delete it in Twenty if the request names that address.

**Bookings** (Cal.diy, `booking` profile or connected, [docs/crm.md](crm.md#booking)): the
attendee's name, email, answers and the booking live in Cal.diy's own database (on our Postgres
server with the profile; with Cal.com Cloud, at Cal.com). Export and deletion do not reach it:
Cal.diy has no API on its web container (API v2 is a separate server we do not run), so an
operator exports or deletes the attendee's bookings in Cal.diy's UI (docs/TODO.md). Our side keeps
the booking webhook only as a short-lived S3 object (`crm-bookings/<day>/...` in `S3_BUCKET`):
the CRM sync deletes it after writing the note, the retention schedule whatever is older than
`BOOKING_PAYLOAD_DAYS` (default 7).

**Website chat with tawk.to** keeps the conversation in the connected tawk.to property. The
CRM hook keeps only the visitor's supplied email under `crm-support/<day>/` until the CRM sync
replaces it with an empty receipt or `BOOKING_PAYLOAD_DAYS` expires. Export or delete the source chat in the property,
and apply the CRM lead procedure above when the visitor is matched only by email.

Organization deletion calls Langfuse (the traces of all the organization's AI calls) and Twenty
(the company and its deal); PostHog, Chatwoot and GA4 hold data per person, so each member's own
deletion removes theirs.

Sources: [PostHog persons API](https://posthog.com/docs/api/persons),
[PostHog data deletion](https://posthog.com/docs/privacy/data-storage),
[PostHog query API](https://posthog.com/docs/api/queries),
[Langfuse API migration](https://langfuse.com/faq/all/deprecated-api-migration),
[Langfuse data deletion](https://langfuse.com/docs/administration/data-deletion),
[Chatwoot API](https://developers.chatwoot.com/api-reference) and its source
(`app/models/contact.rb`, `app/policies/contact_policy.rb`),
[GA4 submitUserDeletion](https://developers.google.com/analytics/devguides/config/admin/v1/rest/v1alpha/properties/submitUserDeletion),
[Sentry data retention](https://docs.sentry.io/security-legal-pii/security/data-retention-periods/),
[GlitchTip install](https://glitchtip.com/documentation/install),
[Umami delete session](https://docs.umami.is/docs/api-reference/delete-website-session),
Twenty's source at `twenty/v2.57.0` (`rest-api-core.service.ts`: `DELETE` without
`soft_delete=true` destroys; `parse-soft-delete-rest-request.util.ts`).

## Retention

The daily Temporal Schedule `privacy-retention` (`PrivacyRetentionWorkflow`, created by the
worker on start; pause or edit it in the Temporal UI) enforces every recorded date:

| What                           | Recorded in                                                          | Enforced by                                                       | What stays                      |
| ------------------------------ | -------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------- |
| AI request/response content    | `ai_calls.content_expires_at` (`AI_CONTENT_RETENTION_DAYS`, 180)     | S3 objects deleted                                                | the `ai_calls` row (metadata)   |
| Data export ZIPs               | `privacy_requests.expires_at` (`PRIVACY_EXPORT_TTL_DAYS`, 7)         | S3 object deleted, `result_key` cleared                           | the request row                 |
| Deleted organizations' records | `privacy_requests.expires_at` (`PRIVACY_ORG_RECORDS_DAYS`, 180)      | organization row deleted, cascading to `ai_calls` and `audit_log` | the request row with its report |
| Webhook events and attempts    | `created_at` + `WEBHOOK_RETENTION_DAYS` (30)                         | `webhook-maintenance` schedule (ADR 0018)                         | -                               |
| Booking webhook payloads       | the day in the key `crm-bookings/<day>/` (`BOOKING_PAYLOAD_DAYS`, 7) | S3 object deleted (the CRM sync deletes it right after use)       | the CRM note                    |

Each run deletes AI content whose expiry passed since the previous successful run (its result is
the watermark), so a call is visited once and a missed day is caught up on the next run.
