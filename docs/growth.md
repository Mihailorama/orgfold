# Rewards and growth loops

Design and alternatives: [ADR 0030](adr/0030-rewards.md). This page is the how-to.

Rewards are code: rules in `config/rewards.json`, one dispatcher, one workflow. There is no rules
engine beyond that file. Everything is behind the `rewards` feature flag (default off).

## What is where

- `config/rewards.json`: the rules. Read by the API (triggers, provider dispatch) and the worker
  (conditions, caps, grants). Validated by `apps/api/src/billing/rewards.ts` (`RewardsConfig`);
  `apps/api/test/rewards.test.ts` fails on a broken file.
- `reward_grants`: one row per reward, tenant table with RLS, unique on `(org_id, rule_id,
  subject)`: a rule rewards a subject once, ever. Reserved first, then settled; the app role may
  update only `status`, `via`, `reward`, `provider_ref` and `expires_at`, and never delete.
- `apps/api/src/billing/rewards.ts`: config, `triggerRewards()` (starts the workflow), `dispatch()`
  (the one dispatcher) and `applyReward()`. `entitlements()` adds unexpired entitlement rewards to
  the limits; the worker's LLM spend check does the same (`worker/billing.py`).
- `services/worker-py/worker/rewards.py` + `RewardWorkflow` (`worker/workflows.py`): hold timer,
  reserve (conditions, cap), apply, settle.
- Web: `/settings/members` (list members; admins invite by email with the onboarding checklist's
  `InviteDialog` and revoke pending invitations). Operators: "Rewards to apply" on the
  organization's page in `/admin` (docs/admin.md).

## A rule

```json
{
  "id": "team-invite",
  "trigger": "invitation.accepted",
  "reward": { "kind": "balance_credit", "amount": "5.00", "currency": "USD" },
  "fallback": { "kind": "entitlement", "key": "projects", "delta": 1, "months": 3 },
  "capPerOrg": 5,
  "holdDays": 14
}
```

- `trigger`: a **server-side** event. Client analytics events (`track()`) never grant anything;
  anyone can send them.
  - `invitation.accepted`: Better Auth's `afterAcceptInvitation` hook. Subject: the new member.
  - `org.profile_completed`: Better Auth's `afterUpdateOrganization` hook, when the organization's
    metadata has every key of the rule's `requiredMetadata`, all non-empty. The shipped rule uses
    `size` and `website`, the keys the onboarding "company details" dialog writes and the API
    validates (`OrgMetadata`, apps/api/src/auth.ts); a test keeps `requiredMetadata` within them.
    Subject: the organization.
  - `referral.welcome` and `referral.converted` reward the new organization and the referrer,
    respectively, on the first paid purchase. Both use the new organization as the subject.
- `reward`, one of:
  - `{ "kind": "balance_credit", "amount": "5.00", "currency": "USD" }`: money, written with
    the currency's minor-unit digits (`500` JPY, `5.000` KWD; `apps/api/src/billing/money.ts`);
  - `{ "kind": "coupon", "couponId": "..." }`: a provider coupon, added to the subscription's
    existing discounts;
  - `{ "kind": "entitlement", "key": "seats" | "projects" | "llmSpendMonthly", "delta": 2,
    "months": 3 }`: more of a plan limit for a while, on our side. `llmSpendMonthly` also names its
    `currency` and raises only that cost currency.
- `fallback` (optional entitlement): used when the provider cannot apply the money or coupon reward
  (no provider customer, other currency, no live subscription for a coupon). Keep it non-monetary
  (seats, projects): free organizations are the cheapest to farm.
- `capPerOrg`: grants of this rule per organization, ever. `holdDays`: the workflow waits this
  long, then checks the conditions.

## Flow

1. The trigger follows a committed account change or a confirmed payment. `triggerRewards()` checks the flag and
   starts `RewardWorkflow` with id `reward-<org>-<rule>-<subject>` and `REJECT_DUPLICATE`. A
   Temporal outage never fails the user's action (Sentry gets the error).
2. The worker sleeps `holdDays` (a Temporal timer), then **reserves** the grant in one transaction
   under an advisory lock on (org, rule): no row yet for this subject (so the reward is never paid
   twice, also after Temporal's retention forgot the workflow id), cap not reached, organization
   not suspended, and per trigger: the invited user is still a member, has a verified email, and
   the account has **never counted for another organization** (`user.invite_reward_org_id`, set
   once, kept when memberships or invitations change); or the profile is still complete.
3. Entitlements apply on our side. Money and coupons go to the API, which owns the billing
   provider: `POST /internal/rewards/apply` with `INTERNAL_API_TOKEN`, keyed by the workflow id,
   which is also the provider's idempotency key. The provider's object id is stored on the row as
   soon as the API answers, so a re-run settles with it instead of calling the provider again; a
   reservation older than a day without it goes to operators (the provider's idempotency key may
   have expired, a second call could credit twice).
4. The row is settled (`applied` or `pending_manual`) with an audit row (`reward.applied` or
   `reward.pending_manual`). Metric `rewards.granted` (labels `rule`, `via`).

## Behaviour per pricing model

The provider declares `invoicing` (`provider`, or `external` for a manual contract) and implements
`applyCredit` and `applyCoupon` if it can (docs/billing.md). The dispatcher uses the org's
`subscriptions` row:

| Organization's billing                                           | Money reward                                    | Coupon reward                    | Entitlement reward |
| ---------------------------------------------------------------- | ----------------------------------------------- | -------------------------------- | ------------------ |
| Flat, per-seat, usage-based or prepaid, invoiced by the provider | customer balance credit: pays the next invoices | coupon added to the subscription | ours               |
| Provider customer without a live subscription                    | customer balance credit                         | fallback                         | ours               |
| Free (no provider customer)                                      | fallback entitlement                            | fallback                         | ours               |
| Manual contract (`invoicing: 'external'`) or no adapter          | `pending_manual` for operators                  | `pending_manual`                 | ours               |
| API link missing, or the API/provider keeps failing              | `pending_manual`                                | `pending_manual`                 | ours               |

A reward with no fallback that cannot be applied automatically is also `pending_manual`. Nothing is
silently dropped: operators see each pending grant on the organization's console page with its
idempotency key and provider reference. **Check the provider for that key first** (look the request with
that idempotency key up in the provider's request logs): when the API timed out after the provider
succeeded, the credit exists already. Otherwise apply it as a credit note or invoice line, then mark
it applied (an `operator.reward.applied` audit row with the reference). Reservations stuck for
over an hour (a workflow that never finished) show there too: mark them applied, or release them
(status `released`, no longer counted against the cap).

## Referrals

Native referrals work with **any billing provider or none**. Enable `referrals` for the link
and attribution and `rewards` for both grants. Both flags default to off. For local testing set
`FLAGS_ON=referrals,rewards` on the API and `VITE_FLAGS_ON=referrals` on the web.

### From link to grant

1. An admin opens `/settings/referrals`. The app creates one code per organization and returns
   `<app>/sign-in?ref=<code>`. The sign-up URL carries the code without browser storage.
   Sign-up sets `user.referral_code` once. The user's first organization records the referring
   organization in `organization.referred_by`. Members cannot refer their own new organization.
2. The first `payment.succeeded` with a positive amount in minor units or a paid
   `credits.purchased` counts. A pack needs no subscription or invoice. An adapter may omit the
   amount for a paid pack. Failed payments, zero amounts and subscription activation alone do
   nothing. The API looks up attribution locally, so neither checkout metadata nor a renewal is
   required. It serializes competing purchases on the organization row and records the first
   receipt as `billing.referral.converted` in the tenant audit log.
3. For manual invoices, an operator enters the amount actually received in **Set contract**
   (`PUT /api/admin/orgs/:id/contract`, optional `paidAmount` in major units of the contract
   currency). Leave it blank until paid. Saving a positive amount sends the same payment event
   after commit, keyed by organization and period end. A signed contract alone never converts.
4. The shipped rules grant project capacity in `reward_grants`. The new organization gets one
   extra project for three months immediately (`referral-welcome`, once). The referrer gets
   three extra projects for six months after a 30-day hold (`referral`, up to 20 referrals).
   These entitlements apply on every plan, including free and manual plans. Configure the
   limits and duration in `config/rewards.json`. Both workflow IDs and grants are unique per
   rule, recipient and referred organization.

### Eligibility and reversals

The worker checks attribution and self-referral on both sides. Set
`referral.blockSameEmailDomain` to reject organizations with an owner email domain in common.
It defaults to off because public mail domains also match. Within one provider and contour,
matching customer IDs or shared saved-card fingerprints (where supported) block both rewards.

At the end of the hold, an existing subscription must be active and have no scheduled
cancellation. An organization that pays once and cancels during the hold earns its referrer
nothing. There is no second-payment requirement. A single paid pack can qualify without a
subscription. Refunds and disputes (`referral.voided`) stop the pending referrer reward.
Already applied bonuses stay. Later purchases cannot restart the hold.

### Optional connectors

- **Stripe promotion codes** are off by default. To offer an additional checkout discount,
  create a Stripe coupon and set `referral.couponId` to its ID in `config/rewards.json`.
  Stripe Checkout looks up or creates a first-time promotion for the link code. A fully
  discounted invoice waits for the first positive payment to trigger the native rewards.
- **Dub Partners** is off by default. Set `DUB_API_KEY` on the API to use Dub's program for
  new links and attribution. The API stores the partner link from `/partners`, sends the
  `?dub_id=` click to `/track/lead`, and records `referred_by = 'dub'`. For these organizations
  Dub handles bonuses and payouts. Paid sales with an amount and currency go to `/track/sale`
  and skip both native rules. Avoid also installing Dub's Stripe app, which would double-count
  sales. Dub calls time out after three seconds. Failures are reported to Sentry and lost sales
  are not retried automatically.

## Add a rule

1. Append it to `config/rewards.json`; `pnpm --filter api test rewards` validates it.
2. For a coupon, create the coupon in the provider first and use its id.
3. A new trigger: add it to `TRIGGERS` (rewards.ts), its condition to `_conditions()` in
   `worker/rewards.py`, and call `triggerRewards()` after the commit of the change that fires it.

## Local and test setup

`INTERNAL_API_TOKEN` and `API_INTERNAL_URL` are in `.env.example`; compose sets the worker's to
`http://api:3000`. Money rewards use stripe-mock in tests; the worker's tests use canned HTTP for
the API. Turn the flag on with `FLAGS_ON=rewards`.

## Privacy

`reward_grants` holds ids only: the subject is a user id for invitation rewards. Exported with the
organization and with the user (rows where they are the subject); kept after a user's erasure like
`ai_calls` (a random id, the org's billing record), deleted with the organization row
(docs/privacy.md).
