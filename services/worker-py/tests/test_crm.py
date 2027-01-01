"""CRM sync: every source event against a fake Twenty (mock transport), idempotency, dry run, and
the workflows on a real Temporal. Users, organizations and subscriptions come from the compose
Postgres, as in production. The HTTP shapes were checked against Twenty v2.56.1 (docs/crm.md)."""

import hashlib
import json
import re
import uuid
from collections.abc import AsyncIterator
from dataclasses import asdict, replace
from datetime import UTC, datetime, timedelta
from typing import Any
from unittest.mock import AsyncMock
from urllib.parse import quote

import asyncpg
import httpx2
import pytest
from temporalio.client import Client
from temporalio.common import WorkflowIDReusePolicy
from temporalio.exceptions import ApplicationError, WorkflowAlreadyStartedError
from temporalio.worker import Worker

from tests.conftest import new_org
from tests.test_billing import PLANS, event, subscribe
from worker import settings
from worker.billing import BillingActivities
from worker.crm import (
    BOOKING_PREFIX,
    SUPPORT_PREFIX,
    Booking,
    CrmActivities,
    CrmEvent,
    Twenty,
    load_config,
)
from worker.s3 import S3, NotFound
from worker.support import Chatwoot
from worker.workflows import BillingEventWorkflow, CrmSyncWorkflow

CONFIG = load_config(settings.CRM_FILE)
UNIQUE = {"people": "appUserId", "companies": "appOrgId", "opportunities": "appOrgId"}
FILTER = re.compile(r'^([\w.]+)\[eq\]:"([^"]*)"$')
SINGULAR = {
    "people": "Person",
    "companies": "Company",
    "opportunities": "Opportunity",
    "notes": "Note",
    "noteTargets": "NoteTarget",
}


@pytest.fixture(scope="module")
async def files() -> AsyncIterator[S3]:
    """S3_BUCKET, where the API puts booking payloads (apps/api/src/routes/crm.ts)."""
    s3 = S3(
        endpoint=settings.S3_ENDPOINT,
        region=settings.S3_REGION,
        access_key=settings.S3_ACCESS_KEY_ID,
        secret_key=settings.S3_SECRET_ACCESS_KEY,
        bucket=settings.S3_BUCKET,
    )
    await s3.ensure_bucket()
    yield s3
    await s3.close()


async def put_booking(files: S3, b: Booking) -> str:
    """What the API does with a booking webhook: the fields go to S3, the key into Temporal."""
    key = f"{BOOKING_PREFIX}{datetime.now(UTC).date()}/{uuid.uuid4()}.json"
    await files.put(key, json.dumps(asdict(b)).encode())
    return key


def field(row: dict[str, Any], path: str) -> Any:
    for part in path.split("."):
        row = row.get(part) or {}
    return row or None


class FakeTwenty:
    """Twenty's REST shapes (`{"data": {"people": [...]}}`, `createPerson`, 400 on a duplicate of
    a unique field) over an in-memory store. Also answers Chatwoot's conversation endpoint."""

    def __init__(self, sender: dict[str, Any] | None = None, verified: bool = True) -> None:
        self.rows: dict[str, list[dict[str, Any]]] = {k: [] for k in SINGULAR}
        self.writes: list[tuple[str, str, Any]] = []
        self.requests: list[tuple[str, str]] = []
        self.sender, self.verified = sender or {}, verified

    def handle(self, req: httpx2.Request) -> httpx2.Response:
        path = req.url.path
        self.requests.append((req.method, path))
        if path.startswith("/api/v1/accounts/"):  # Chatwoot
            meta = {"sender": self.sender, "hmac_verified": self.verified}
            return httpx2.Response(200, json={"id": 42, "meta": meta})
        assert req.headers["authorization"] == "Bearer key"
        parts = path.removeprefix("/rest/").split("/")
        plural, rows = parts[0], self.rows[parts[0]]
        body: Any = json.loads(req.content) if req.content else None
        if req.method == "GET" and len(parts) == 2:
            row = next(r for r in rows if r["id"] == parts[1])
            return httpx2.Response(200, json={"data": {SINGULAR[plural].lower(): row}})
        if req.method == "GET":
            match = FILTER.match(req.url.params.get("filter", ""))
            assert match, req.url
            found = [r for r in rows if field(r, match[1]) == match[2]]
            return httpx2.Response(200, json={"data": {plural: found}})
        self.writes.append((req.method, plural, body))
        if req.method == "POST":
            for key in (UNIQUE.get(plural), "appEventId", "emails.primaryEmail"):
                if (
                    key
                    and field(body, key)
                    and any(field(r, key) == field(body, key) for r in rows)
                ):
                    return httpx2.Response(
                        400, json={"messages": ["A duplicate entry was detected"]}
                    )
            row = {"id": str(uuid.uuid4()), "companyId": None, **body}
            rows.append(row)
            return httpx2.Response(201, json={"data": {f"create{SINGULAR[plural]}": row}})
        row = next(r for r in rows if r["id"] == parts[1])
        row.update(body)
        return httpx2.Response(200, json={"data": {f"update{SINGULAR[plural]}": row}})

    def activities(self, pool: asyncpg.Pool, files: S3, *, chatwoot: bool = False) -> CrmActivities:
        http = httpx2.AsyncClient(transport=httpx2.MockTransport(self.handle))
        return CrmActivities(
            pool=pool,
            crm=Twenty("http://twenty.test", "key", http),
            config=CONFIG,
            plans=PLANS,
            chatwoot=Chatwoot("http://cw.test", "t", "https://cw.example", http)
            if chatwoot
            else None,
            files=files,
            booking_url="https://cal.example.com",
        )

    def count(self, method: str, plural: str) -> int:
        return sum(1 for m, p, _ in self.writes if (m, p) == (method, plural))


async def new_user(
    pool: asyncpg.Pool, org_id: str | None = None, email: str = "", verified: bool = True
) -> str:
    user_id = str(uuid.uuid4())
    await pool.execute(
        'insert into "user" (id, name, email, email_verified) values ($1, $2, $3, $4)',
        user_id,
        "Ada Lovelace",
        email or f"{user_id}@example.com",
        verified,
    )
    if org_id:
        await pool.execute(
            "insert into member (id, organization_id, user_id, role, created_at)"
            " values ($1, $2, $3, 'owner', now())",
            str(uuid.uuid4()),
            org_id,
            user_id,
        )
    return user_id


async def test_dry_run_without_credentials(pool: asyncpg.Pool, files: S3) -> None:
    acts = CrmActivities(
        pool=pool, crm=None, config=CONFIG, plans=PLANS, chatwoot=None, files=files, booking_url=""
    )
    assert await acts.sync(CrmEvent(kind="user.created", eventId="user:x", userId="x")) == "dry-run"
    with pytest.raises(ApplicationError, match="CRM is not configured") as error:
        await acts.sync(CrmEvent(kind="tawk.chat", eventId="tawk:x"))
    assert error.value.non_retryable


async def test_signup_and_org_create_person_and_company_once(pool: asyncpg.Pool, files: S3) -> None:
    fake = FakeTwenty()
    acts = fake.activities(pool, files)
    org_id = await new_org(pool)
    user_id = await new_user(pool, org_id)
    for _ in range(2):  # a retried activity or a second start changes nothing
        assert (
            await acts.sync(CrmEvent("user.created", f"user:{user_id}", userId=user_id)) == "person"
        )
        e = CrmEvent("org.created", f"org:{org_id}", userId=user_id, orgId=org_id)
        assert await acts.sync(e) == "company"
    [person], [company] = fake.rows["people"], fake.rows["companies"]
    assert person["appUserId"] == user_id
    assert person["name"] == {"firstName": "Ada", "lastName": "Lovelace"}
    assert (company["appOrgId"], company["name"]) == (org_id, org_id)
    assert person["companyId"] == company["id"]
    assert fake.count("POST", "people") == fake.count("POST", "companies") == 1


async def test_lead_from_a_booking_becomes_the_signed_up_user(
    pool: asyncpg.Pool, files: S3
) -> None:
    fake = FakeTwenty()
    acts = fake.activities(pool, files)
    email = f"{uuid.uuid4()}@example.com"
    b = Booking("BOOKING_CREATED", "uid1", "Demo", "2026-11-10T10:00:00Z", email, "Grace Hopper")
    key = await put_booking(files, b)
    assert await acts.sync(CrmEvent("booking", "cal:BOOKING_CREATED:uid1:t", bookingKey=key)) == (
        "note"
    )
    user_id = await new_user(pool, email=email)
    await acts.sync(CrmEvent("user.created", f"user:{user_id}", userId=user_id))
    [person] = fake.rows["people"]  # matched by email and stamped with the app user id
    assert (person["appUserId"], person["name"]["firstName"]) == (user_id, "Grace")


async def test_tawk_chat_writes_one_note_and_discards_transient_email(
    pool: asyncpg.Pool, files: S3
) -> None:
    fake = FakeTwenty()
    acts = fake.activities(pool, files)
    key = f"{SUPPORT_PREFIX}{datetime.now(UTC).date()}/{uuid.uuid4()}.json"
    email = f"{uuid.uuid4()}@example.com"
    await files.put(key, json.dumps({"email": email}).encode())
    e = CrmEvent("tawk.chat", "tawk:fixture", supportKey=key)
    assert await acts.sync(e) == "note"
    assert await acts.sync(e) == "gone"
    assert await files.get(key) == b"{}"
    [person] = fake.rows["people"]
    assert not person.get("appUserId")
    [note] = fake.rows["notes"]
    assert note["appEventId"] == e.eventId
    assert email not in str(note)
    assert fake.count("POST", "notes") == 1


async def test_solidtime_report_links_one_note_to_the_explicit_company() -> None:
    fake = FakeTwenty()
    company_id = str(uuid.uuid4())
    client_id = str(uuid.uuid4())
    fake.rows["companies"].append({"id": company_id, "name": "Mapped company"})
    files = AsyncMock(spec=S3)
    key = "crm-solidtime/2026-11-28/fixture.json"
    files.get.return_value = json.dumps(
        {
            "clientId": client_id,
            "companyId": company_id,
            "title": "Solidtime hours, 2026-10-29 through 2026-11-27 UTC",
            "body": "Total: 1 h\n\n- Launch: 1 h",
        }
    ).encode()
    acts = fake.activities(AsyncMock(spec=asyncpg.Pool), files)
    event = CrmEvent(
        "solidtime.report",
        "solidtime:fixture",
        solidtimeKey=key,
        solidtimeCompanyId=company_id.upper(),
    )
    files.get.side_effect = NotFound(key)
    with pytest.raises(ApplicationError, match="snapshot expired"):
        await acts.sync(event)
    files.get.side_effect = None
    payload = files.get.return_value
    before = list(fake.requests)
    for corrupt in (
        b"[]",
        b"{}",
        b"\xff",
        b'{"title":"\xed\xa0\x80"}',
        b'{"value":' + b"1" * 5000 + b"}",
        json.dumps({"companyId": company_id, "title": "Invalid\ud800", "body": "Invalid"}).encode(),
        json.dumps({"companyId": company_id, "title": "Invalid"}).encode(),
        json.dumps(
            {"companyId": company_id, "clientId": 42, "title": "Invalid", "body": "Invalid"}
        ).encode(),
        json.dumps({"companyId": str(uuid.uuid4()), "delivered": True}).encode(),
    ):
        files.get.return_value = corrupt
        with pytest.raises(ApplicationError) as error:
            await acts.sync(event)
        assert error.value.non_retryable
        assert fake.requests == before
    assert fake.count("POST", "notes") == 0
    files.get.return_value = payload
    assert await acts.sync(event) == "note"
    marker = json.dumps(
        {"companyId": company_id, "delivered": True, "clientId": client_id}
    ).encode()
    files.get.return_value = marker
    assert await acts.sync(event) == "note"
    files.get.return_value = json.dumps(
        {"companyId": company_id, "delivered": True, "clientId": None}
    ).encode()
    assert await acts.sync(CrmEvent("solidtime.report", event.eventId, solidtimeKey=key)) == "note"
    files.get.side_effect = NotFound(key)
    assert await acts.sync(event) == "note"
    assert fake.count("POST", "notes") == 1
    [note] = fake.rows["notes"]
    assert note["bodyV2"]["markdown"] == "Total: 1 h\n\n- Launch: 1 h"
    [target] = fake.rows["noteTargets"]
    assert (target["noteId"], target["targetCompanyId"]) == (note["id"], company_id)
    files.put.assert_awaited_once_with(key, marker)


async def test_crm_lookup_failure_has_no_email_or_query_in_report() -> None:
    email = "private+visitor@example.com"
    async with httpx2.AsyncClient(
        transport=httpx2.MockTransport(lambda request: httpx2.Response(401, request=request))
    ) as http:
        crm = Twenty("https://twenty.example.test", "fixture-key", http)
        with pytest.raises(ApplicationError, match="CRM returned HTTP 401") as exc:
            await crm.person(app_user_id="", email=email, name="")
    assert email not in str(exc.value)
    assert quote(email, safe="") not in str(exc.value)
    assert exc.value.__cause__ is None


async def test_unverified_signup_does_not_claim_a_person(pool: asyncpg.Pool, files: S3) -> None:
    """Signing up with someone else's address must not take over their CRM person (a lead from a
    booking or a support chat): only a verified email matches."""
    fake = FakeTwenty()
    acts = fake.activities(pool, files)
    email = f"{uuid.uuid4()}@example.com"
    b = Booking("BOOKING_CREATED", "uid2", "Demo", "2026-11-10T10:00:00Z", email, "Grace Hopper")
    await acts.sync(CrmEvent("booking", "cal:x", bookingKey=await put_booking(files, b)))
    org_id = await new_org(pool)
    user_id = await new_user(pool, org_id, email=email, verified=False)
    user = CrmEvent("user.created", f"user:{user_id}", userId=user_id)
    assert await acts.sync(user) == "unverified"
    e = CrmEvent("org.created", f"org:{org_id}", userId=user_id, orgId=org_id)
    assert await acts.sync(e) == "company"  # the company, without its unverified creator
    [lead] = fake.rows["people"]
    assert "appUserId" not in lead and lead["companyId"] is None

    # Verified (the API starts the person sync then): now the lead is theirs, in their company.
    await pool.execute('update "user" set email_verified = true where id = $1', user_id)
    assert await acts.sync(user) == "person"
    [person], [company] = fake.rows["people"], fake.rows["companies"]
    assert (person["appUserId"], person["companyId"]) == (user_id, company["id"])


async def test_missing_user_is_retried_not_dropped(pool: asyncpg.Pool, files: S3) -> None:
    acts = FakeTwenty().activities(pool, files)
    with pytest.raises(Exception, match="not found"):
        await acts.sync(CrmEvent("user.created", "user:none", userId=str(uuid.uuid4())))


async def test_billing_moves_the_deal_by_the_subscription_status(
    pool: asyncpg.Pool, files: S3
) -> None:
    fake = FakeTwenty()
    acts = fake.activities(pool, files)
    billing = BillingActivities(pool, PLANS)
    org_id = await new_org(pool)
    t0 = datetime.now(UTC)
    activated = event(org_id, "subscription.activated", t0)
    canceled = event(org_id, "subscription.canceled", t0 + timedelta(minutes=1))

    def child(e: Any) -> Any:  # what BillingEventWorkflow starts after applying `e`
        return acts.sync(
            CrmEvent("billing", f"billing:stripe:{e.eventId}", orgId=org_id, billingType=e.type)
        )

    assert await child(activated) == "ignored"  # no subscription row yet: nothing to map
    assert await billing.apply_billing_event(activated)
    assert await child(activated) == "stage CUSTOMER"
    assert await billing.apply_billing_event(canceled)
    assert await child(canceled) == "stage CHURNED"
    # The activated child retried last (Temporal retries in any order): the stage follows our
    # row, not the event, so the deal stays churned.
    assert await child(activated) == "stage CHURNED"
    [deal] = fake.rows["opportunities"]
    assert (deal["stage"], deal["appOrgId"], deal["name"]) == ("CHURNED", org_id, "Subscription")
    assert deal["companyId"] == fake.rows["companies"][0]["id"]
    assert fake.count("POST", "opportunities") == 1


async def test_signal_tags_only_qualifying_organizations(pool: asyncpg.Pool, files: S3) -> None:
    fake = FakeTwenty()
    acts = fake.activities(pool, files)
    team, solo, paid = await new_org(pool), await new_org(pool), await new_org(pool)
    user_id = await new_user(pool, team)
    for org in (solo, paid):
        await pool.execute(
            "insert into member (id, organization_id, user_id, role, created_at)"
            " values ($1, $2, $3, 'owner', now())",
            str(uuid.uuid4()),
            org,
            user_id,
        )
    await new_user(pool, team)  # team: 2 members, free plan
    await new_user(pool, paid)  # paid: 2 members, on pro
    await subscribe(pool, paid)
    e = CrmEvent("signal", "posthog:ev1", userId=user_id, signal="ACTIVE_TEAM_FREE")
    assert await acts.sync(e) == "tagged 1"
    [company] = fake.rows["companies"]
    assert (company["appOrgId"], company["productSignals"]) == (team, ["ACTIVE_TEAM_FREE"])
    [note] = fake.rows["notes"]
    assert note["title"] == "Signal: Active team on free plan"
    # The next event of the same kind: already tagged, so no new note.
    e2 = CrmEvent("signal", "posthog:ev2", userId=user_id, signal="ACTIVE_TEAM_FREE")
    assert await acts.sync(e2) == "tagged 0"
    assert len(fake.rows["notes"]) == 1
    assert await acts.sync(CrmEvent("signal", "posthog:ev3", userId=user_id, signal="X")) == (
        "ignored"
    )


async def test_support_conversation_note_links_back(pool: asyncpg.Pool, files: S3) -> None:
    org_id = await new_org(pool)
    user_id = await new_user(pool, org_id)
    sender = {"identifier": user_id, "email": "other@example.com", "name": "Ada"}
    fake = FakeTwenty(sender)
    acts = fake.activities(pool, files, chatwoot=True)
    await acts.sync(CrmEvent("user.created", f"user:{user_id}", userId=user_id))
    e = CrmEvent("support.conversation", "chatwoot:1:42", accountId=1, conversationId=42)
    assert await acts.sync(e) == "note"
    assert await acts.sync(e) == "note"
    [person] = fake.rows["people"]  # verified identifier: our user, not a new contact
    [note] = fake.rows["notes"]
    assert note["appEventId"] == "chatwoot:1:42"
    assert "https://cw.example/app/accounts/1/conversations/42" in note["bodyV2"]["markdown"]
    [company] = fake.rows["companies"]  # the person joined their organization's company
    targets = {
        (t["noteId"], t.get("targetPersonId"), t.get("targetCompanyId"))
        for t in fake.rows["noteTargets"]
    }
    assert targets == {(note["id"], person["id"], None), (note["id"], None, company["id"])}


async def test_queued_crm_stays_on_its_desk(
    pool: asyncpg.Pool, files: S3, monkeypatch: pytest.MonkeyPatch
) -> None:
    old = "https://old.example.com"
    monkeypatch.setattr(settings, "CHATWOOT_LEGACY_ORIGIN", old)
    fake = FakeTwenty({"email": "visitor@example.com"})
    acts = fake.activities(pool, files, chatwoot=True)
    legacy = CrmEvent("support.conversation", "chatwoot:1:42", accountId=1, conversationId=42)
    assert await acts.sync(legacy) == "no-chatwoot"
    previous = replace(legacy, deskId=hashlib.sha256(old.encode()).hexdigest())
    assert await acts.sync(previous) == "no-chatwoot"
    assert not fake.requests
    desk = hashlib.sha256(b"https://cw.example").hexdigest()
    current = replace(legacy, eventId=f"{legacy.eventId}-{desk}", deskId=desk)
    assert await acts.sync(current) == "note"
    assert await acts.sync(current) == "note"
    assert [n["appEventId"] for n in fake.rows["notes"]] == [current.eventId]


async def test_unverified_identifier_is_not_trusted(pool: asyncpg.Pool, files: S3) -> None:
    user_id = await new_user(pool)
    fake = FakeTwenty({"identifier": user_id, "email": "visitor@example.com"}, verified=False)
    acts = fake.activities(pool, files, chatwoot=True)
    e = CrmEvent("support.conversation", "chatwoot:1:43", accountId=1, conversationId=43)
    assert await acts.sync(e) == "note"
    [person] = fake.rows["people"]
    assert "appUserId" not in person
    assert person["emails"]["primaryEmail"] == "visitor@example.com"


async def test_booking_notes_once_per_change_and_repair_targets(
    pool: asyncpg.Pool, files: S3
) -> None:
    fake = FakeTwenty()
    acts = fake.activities(pool, files)
    email = f"{uuid.uuid4()}@example.com"

    async def sync(trigger: str, uid: str, start: str, previous: str = "") -> Any:
        key = await put_booking(
            files, Booking(trigger, uid, "Demo", start, email, "Grace", previous)
        )
        result = await acts.sync(
            CrmEvent("booking", f"cal:{trigger}:{uid}:{start}", bookingKey=key)
        )
        with pytest.raises(NotFound):  # the attendee's details are gone after use
            await files.get(key)
        return result

    assert await sync("BOOKING_CREATED", "b1", "2026-11-10T10:00:00Z") == "note"
    assert await sync("BOOKING_CREATED", "b1", "2026-11-10T10:00:00Z") == "note"  # redelivery
    assert await sync("BOOKING_RESCHEDULED", "b2", "2026-11-11T10:00:00Z", "b1") == "note"
    assert await sync("BOOKING_CANCELLED", "b2", "2026-11-11T10:00:00Z") == "note"
    titles = [n["title"] for n in fake.rows["notes"]]
    assert titles == ["Booked: Demo", "Rescheduled: Demo", "Cancelled: Demo"]
    assert "https://cal.example.com/booking/b1" in fake.rows["notes"][1]["bodyV2"]["markdown"]
    assert len(fake.rows["people"]) == 1
    assert len(fake.rows["noteTargets"]) == 3  # one person each, no company yet

    # A crash between the note and its target: the retry links the existing note.
    fake.rows["noteTargets"].clear()
    assert await sync("BOOKING_CREATED", "b1", "2026-11-10T10:00:00Z") == "note"
    assert len(fake.rows["notes"]) == 3
    assert len(fake.rows["noteTargets"]) == 1
    # A retry after the payload was deleted (the note is already there): nothing to do.
    assert await acts.sync(CrmEvent("booking", "cal:y", bookingKey=f"{BOOKING_PREFIX}x.json")) == (
        "gone"
    )


async def test_workflows_start_once_and_billing_starts_the_crm_child(
    pool: asyncpg.Pool, files: S3
) -> None:
    fake = FakeTwenty()
    crm = fake.activities(pool, files)
    org_id = await new_org(pool)
    queue = f"test-{uuid.uuid4()}"
    client = await Client.connect(settings.TEMPORAL_ADDRESS, namespace=settings.TEMPORAL_NAMESPACE)
    async with Worker(
        client,
        task_queue=queue,
        workflows=[BillingEventWorkflow, CrmSyncWorkflow],
        activities=[BillingActivities(pool, PLANS).apply_billing_event, crm.sync],
    ):
        e = CrmEvent("org.created", f"org:{org_id}", orgId=org_id)
        start = lambda: client.execute_workflow(  # noqa: E731
            CrmSyncWorkflow.run,
            e,
            id=f"crm-{e.eventId}",  # same scheme as apps/api/src/temporal.ts
            task_queue=queue,
            id_reuse_policy=WorkflowIDReusePolicy.REJECT_DUPLICATE,
        )
        assert await start() == "company"
        with pytest.raises(WorkflowAlreadyStartedError):
            await start()

        b = event(org_id, "subscription.activated", datetime.now(UTC))
        await client.execute_workflow(
            BillingEventWorkflow.run, b, id=f"billing-stripe-{b.eventId}", task_queue=queue
        )
        child = client.get_workflow_handle(f"crm-billing:stripe:{b.eventId}")
        assert await child.result() == "stage CUSTOMER"
    assert fake.rows["opportunities"][0]["stage"] == "CUSTOMER"
