import { createHash } from 'node:crypto';
import {
  Client,
  Connection,
  WorkflowExecutionAlreadyStartedError,
  WorkflowNotFoundError,
} from '@temporalio/client';
import { OpenTelemetryWorkflowClientInterceptor } from '@temporalio/interceptors-opentelemetry/lib/client';
import type { BillingEvent } from './billing/provider.ts';
import type { EmailKind } from './email.ts';
import { env } from './env.ts';

let client: Promise<Client> | undefined;

export function temporal(): Promise<Client> {
  client ??= Connection.connect({ address: env.TEMPORAL_ADDRESS }).then(
    (connection) =>
      new Client({
        connection,
        namespace: env.TEMPORAL_NAMESPACE,
        interceptors: { workflow: [new OpenTelemetryWorkflowClientInterceptor()] },
      }),
  );
  return client;
}

export async function closeTemporal() {
  if (client) await (await client).connection.close();
}

/** Contract with services/worker-py: workflow type, id and argument shape. */
export type ProjectCreated = {
  orgId: string;
  projectId: string;
  name: string;
  /** User who triggered it; recorded as actor of the AI calls the workflow makes. */
  actorId: string | null;
};
export const projectWorkflowId = (projectId: string) => `project-created-${projectId}`;

/** Starts one active workflow per id, optionally allowing reuse after an unsuccessful run. */
async function startOnce(
  type: string,
  workflowId: string,
  arg: object,
  retryFailed = false,
): Promise<boolean> {
  try {
    await (await temporal()).workflow.start(type, {
      taskQueue: env.TEMPORAL_TASK_QUEUE,
      workflowId,
      workflowIdReusePolicy: retryFailed ? 'ALLOW_DUPLICATE_FAILED_ONLY' : 'REJECT_DUPLICATE',
      args: [arg],
    });
    return true;
  } catch (err) {
    if (err instanceof WorkflowExecutionAlreadyStartedError) return false;
    throw err;
  }
}

/** Idempotent: the workflow id is derived from the project id, duplicates are rejected. */
export async function startProjectCreated(event: ProjectCreated) {
  await startOnce('ProjectCreatedWorkflow', projectWorkflowId(event.projectId), event);
}

/** Service desk (docs/support.md). Ids only: the worker reads message content from Chatwoot. */
export type SupportConversation = { accountId: number; conversationId: number };
function deskIds(legacy: string) {
  const current = URL.parse(env.CHATWOOT_PUBLIC_URL || env.CHATWOOT_URL || '')?.origin;
  // A renamed install still owns the workflows started under its first origin.
  const origin =
    current &&
    env.STACK_MODES?.split(',').includes('support:install') &&
    env.CHATWOOT_INSTALL_ORIGINS.includes(current)
      ? env.CHATWOOT_INSTALL_ORIGINS[0]
      : current;
  const deskId = origin && createHash('sha256').update(origin).digest('hex');
  const id = deskId && origin !== env.CHATWOOT_LEGACY_ORIGIN ? `${legacy}-${deskId}` : legacy;
  return { legacy, id, deskId };
}
// Manual upgrades without setup have no record of the desk that owns legacy ids.
async function legacyRunning(legacy: string) {
  return !env.CHATWOOT_LEGACY_ORIGIN && (await executionStatus(legacy)) === 'RUNNING';
}
const triageIds = (c: SupportConversation) =>
  deskIds(`support-triage-${c.accountId}-${c.conversationId}`);
export const supportTriageWorkflowId = (c: SupportConversation) => triageIds(c).id;
/** One triage per conversation: the first incoming message starts it, later ones are no-ops. */
export async function startSupportTriage(c: SupportConversation) {
  const { legacy, id, deskId } = triageIds(c);
  if (deskId && (await legacyRunning(legacy))) return false;
  return startOnce('SupportTriageWorkflow', id, { ...c, deskId });
}

/** Stack console (docs/admin.md "Plan a change"). Id only: the worker reads the request from the row. */
export type StackPlan = { planId: string };
export const startStackPlan = (p: StackPlan) =>
  startOnce('StackPlanWorkflow', `stack-plan-${p.planId}`, p);

/** A tracker item linked to conversations was closed; `closeId` makes each close event unique. */
export type SupportIssueClosed = {
  tracker: 'github' | 'plane';
  issueId: string;
  /** Release tag from the `Released in vX.Y.Z` comment (GitHub or Plane); empty for a close. */
  release?: string;
  /** Plane user id of the release comment's author; the worker acts only on its own comments. */
  author?: string;
};
export const supportClosedWorkflowId = (e: SupportIssueClosed, closeId: string) =>
  `support-closed-${e.tracker}-${e.issueId}-${closeId}`;
export const startSupportIssueClosed = (e: SupportIssueClosed, closeId: string) =>
  startOnce('SupportIssueClosedWorkflow', supportClosedWorkflowId(e, closeId), e);
/**
 * Lite Telegram support (docs/support.md). Contract with services/worker-py (worker/telegram.py):
 * ids only; the worker copies messages by id, so their content stays in Telegram. `userId` is the
 * app user of a verified `/start` link, `s3Key` the redacted title of a `/bug` or `/feature`.
 */
export type TelegramUpdate = {
  chatId: number;
  messageId: number;
  fromId: number;
  threadId?: number;
  command?: 'start' | 'bug' | 'feature' | 'other';
  userId?: string;
  linkFailed?: boolean;
  s3Key?: string;
  lang?: string;
};
export const telegramChatWorkflowId = (u: TelegramUpdate) =>
  `telegram-chat-${u.chatId}-${u.threadId ?? 0}`;
/** One workflow per chat or topic relays its messages in order; each message is a signal. */
export async function queueTelegramUpdate(u: TelegramUpdate) {
  await (await temporal()).workflow.signalWithStart('TelegramChatWorkflow', {
    taskQueue: env.TEMPORAL_TASK_QUEUE,
    workflowId: telegramChatWorkflowId(u),
    args: [{ pending: [], seen: [] }],
    signal: 'message',
    signalArgs: [u],
  });
}
/** CRM sync (docs/crm.md). Contract with services/worker-py (worker/crm.py, CrmEvent). Ids only. */
export type CrmEvent = {
  kind:
    | 'user.created'
    | 'org.created'
    | 'signal'
    | 'support.conversation'
    | 'booking'
    | 'tawk.chat'
    | 'solidtime.report';
  /** Source event id: the workflow id and the CRM note's appEventId, so it is applied once. */
  eventId: string;
  userId?: string;
  orgId?: string;
  signal?: string;
  accountId?: number;
  conversationId?: number;
  deskId?: string;
  /** Booking: the S3 key of the webhook's booking fields, written by the API (routes/crm.ts). */
  bookingKey?: string;
  supportKey?: string;
  solidtimeKey?: string;
  solidtimeCompanyId?: string;
};
export const crmWorkflowId = (eventId: string) => `crm-${eventId}`;
export const crmExecutionStatus = (eventId: string) => executionStatus(crmWorkflowId(eventId));
async function executionStatus(workflowId: string) {
  try {
    const { status } = await (await temporal()).workflow.getHandle(workflowId).describe();
    return status.name;
  } catch (err) {
    if (err instanceof WorkflowNotFoundError) return null;
    throw err;
  }
}
export async function crmDeliveryStatus(eventId: string) {
  const status = await crmExecutionStatus(eventId);
  if (status === null) return null;
  if (status === 'COMPLETED') return 'delivered';
  if (status === 'RUNNING' || status === 'CONTINUED_AS_NEW') return 'queued';
  return 'failed';
}
export const crmEventSeen = async (eventId: string) => (await crmDeliveryStatus(eventId)) !== null;
/** The worker writes to the CRM, or only logs without TWENTY_API_URL/KEY (dry run). */
export async function startCrmSync(e: CrmEvent) {
  if (e.kind === 'support.conversation') {
    const { id, deskId } = deskIds(e.eventId);
    if (deskId && (await legacyRunning(crmWorkflowId(e.eventId)))) return false;
    e = { ...e, eventId: id, deskId };
  }
  return startOnce(
    'CrmSyncWorkflow',
    crmWorkflowId(e.eventId),
    e,
    e.kind === 'solidtime.report' || e.kind === 'tawk.chat',
  );
}

/**
 * Contract with services/worker-py (worker/tracker.py): a redacted tracker item whose title and
 * body are the JSON object at `s3Key` (uploads bucket). The worker files it and deletes the object.
 */
export type TrackerItem = { producer: 'cjm-regression' | 'from-users'; s3Key: string };
export const startTrackerItem = (item: TrackerItem, hash: string) =>
  startOnce('TrackerItemWorkflow', `tracker-item-${hash}`, item);
/** Contract with services/worker-py (worker/mail.py): one rendered email to one recipient. */
export type SendEmail = {
  kind: EmailKind;
  to: string;
  subject: string;
  html: string;
  text: string;
  /** Extra headers; the worker sends only List-Unsubscribe and List-Unsubscribe-Post. */
  headers?: Record<string, string>;
  /** Marketing mail: the recipient, whose opt-in the worker checks again before delivery. */
  userId?: string;
};
/** `key` identifies one send (token, invitation id + expiry); only its hash is in the id. */
export const emailWorkflowId = (kind: SendEmail['kind'], key: string) =>
  `email-${kind}-${createHash('sha256').update(key).digest('hex').slice(0, 32)}`;

/** Delivery and SMTP retries happen in the worker; a duplicate start for the same key is a no-op. */
export async function startSendEmail(email: SendEmail, key: string) {
  try {
    await (await temporal()).workflow.start('SendEmailWorkflow', {
      taskQueue: env.EMAIL_TASK_QUEUE,
      workflowId: emailWorkflowId(email.kind, key),
      workflowIdReusePolicy: 'REJECT_DUPLICATE',
      args: [email],
    });
  } catch (err) {
    if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
  }
}

/**
 * Applies one normalized billing event in the worker (BillingEventWorkflow). The workflow id is
 * the provider's event id, so a webhook delivered twice is applied once; the activity is also
 * idempotent (docs/billing.md). Throws if Temporal is unreachable: the webhook then answers 5xx
 * and the provider redelivers it.
 */
export const billingWorkflowId = (e: { provider: string; eventId: string }) =>
  `billing-${e.provider}-${e.eventId}`;
export async function startBillingEvent(event: BillingEvent) {
  try {
    await (await temporal()).workflow.start('BillingEventWorkflow', {
      taskQueue: env.TEMPORAL_TASK_QUEUE,
      workflowId: billingWorkflowId(event),
      workflowIdReusePolicy: 'REJECT_DUPLICATE',
      args: [event],
    });
  } catch (err) {
    if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
  }
}

/** Contract with services/worker-py (worker/billing.py ContractPeriod). */
export type ContractPeriod = { orgId: string; periodEnd: string };
/**
 * A durable timer to the end of a manual contract's period (ContractPeriodWorkflow): then the
 * worker marks it `past_due` unless the period was extended meanwhile. One per org and end.
 */
export const startContractPeriod = (p: ContractPeriod) =>
  startOnce('ContractPeriodWorkflow', `billing-contract-${p.orgId}-${Date.parse(p.periodEnd)}`, p);

/** Contract with services/worker-py (worker/webhooks.py): ids only, the payload stays in the DB. */
export type WebhookEvent = {
  orgId: string;
  eventId: string;
  deliveryIds: string[];
  /** Replay: send even if the delivery already succeeded. */
  replay?: boolean;
};

/**
 * Delivers one event to its endpoints (retries with backoff in the worker). `workflowId` is
 * `webhook-event-<eventId>` for the first delivery (duplicates rejected) and unique per replay.
 */
export async function startWebhookEvent(event: WebhookEvent, workflowId: string) {
  try {
    await (await temporal()).workflow.start('WebhookEventWorkflow', {
      taskQueue: env.TEMPORAL_TASK_QUEUE,
      workflowId,
      workflowIdReusePolicy: 'REJECT_DUPLICATE',
      args: [event],
    });
  } catch (err) {
    if (!(err instanceof WorkflowExecutionAlreadyStartedError)) throw err;
  }
}

/**
 * Contract with services/worker-py (worker/privacy.py): one data-subject request (docs/privacy.md).
 * Ids only; the worker reads everything else from the DB and the tools.
 */
export type PrivacyRequest = {
  requestId: string;
  kind: 'export' | 'deletion';
  subjectType: 'user' | 'org';
  subjectId: string;
  /** ISO time: a deletion waits until then (grace period) and can be cancelled meanwhile. */
  executeAfter: string;
  /** Export: the "ready" mail, sent by the worker once the ZIP is stored. */
  email?: SendEmail;
  /** User deletion: GA4 client id from the requesting browser's `_ga` cookie (GA4 User Deletion). */
  gaClientId?: string;
};
export const privacyWorkflowId = (r: Pick<PrivacyRequest, 'kind' | 'requestId'>) =>
  `privacy-${r.kind}-${r.requestId}`;

/** One workflow per request id; the request row is the idempotency key. */
export const startPrivacyRequest = (r: PrivacyRequest) =>
  startOnce(
    r.kind === 'export' ? 'DataExportWorkflow' : 'DataDeletionWorkflow',
    privacyWorkflowId(r),
    r,
  );

/** Wakes a deletion in its grace period; it re-reads the row (already `cancelled`) and stops. */
export async function signalPrivacyCancel(requestId: string) {
  await (await temporal()).workflow
    .getHandle(privacyWorkflowId({ kind: 'deletion', requestId }))
    .signal('cancel');
}

/**
 * Contract with services/worker-py (worker/rewards.py, RewardRequest): one rule for one subject
 * (docs/growth.md). The id makes a rule reward a subject at most once, whoever triggers it again.
 */
export type RewardRequest = {
  orgId: string;
  ruleId: string;
  /** What the rule counts once: invited user id, the org id, the referred org id. */
  subject: string;
  /** User whose action triggered it (invitation: the new member, checked again after the hold). */
  userId: string | null;
  /** From config/rewards.json: the worker waits this long, then checks the conditions. */
  holdDays: number;
};
export const rewardWorkflowId = (r: Pick<RewardRequest, 'orgId' | 'ruleId' | 'subject'>) =>
  `reward-${r.orgId}-${r.ruleId}-${r.subject}`;
export const startReward = (r: RewardRequest) =>
  startOnce('RewardWorkflow', rewardWorkflowId(r), r);
