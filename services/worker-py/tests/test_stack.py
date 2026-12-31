"""Stack console planning agent (worker/stack.py)."""

import json
import uuid
from collections.abc import AsyncIterator, Sequence
from pathlib import Path
from runpy import run_path
from typing import Any

import asyncpg
import pytest

from tests.conftest import new_org
from worker import settings
from worker.activities import ModelChoice
from worker.ai import AllowedModel, Completion, Gateway, Message
from worker.s3 import S3
from worker.stack import StackActivities, StackPlan, load_catalog, parse_modes, plan_input
from worker.stack_draft import parse_plan

CATALOG = load_catalog(settings.COMPONENTS_FILE)
MODES = "core:install,postgres:install,s3:install,smtp:connect,crm:skip,vault:install"


def test_parse_plan_keeps_only_catalog_actions_that_change_something():
    text = json.dumps(
        {
            "reply": "Plan.",
            "actions": [
                {"component": "crm", "mode": "install"},
                {"component": "crm", "mode": "install"},  # duplicate
                {"component": "vault", "mode": "install"},  # already so
            ],
        }
    )
    assert parse_plan(f"```json\n{text}\n```", CATALOG, parse_modes(MODES)) == (
        "Plan.",
        [{"component": "crm", "mode": "install"}],
    )
    assert parse_plan("no json", CATALOG, {}) is None
    assert parse_plan('{"actions": []}', CATALOG, {}) is None  # no reply


def test_plan_input_shows_offers_without_permitting_base_changes():
    message = plan_input(CATALOG, {"smtp": "skip"}, "We need transactional email, no budget")
    entries = json.loads(message.removeprefix("Catalog:\n").split("\n\n", 1)[0])
    by_id = {c["id"]: c for c in entries}
    for c in json.loads(settings.COMPONENTS_FILE.read_text())["components"]:
        if c.get("offers"):
            assert by_id[c["id"]]["offers"] == c["offers"]
    assert "connect" in by_id["analytics"]["modes"]
    assert by_id["smtp"]["modes"] == []
    assert "SMTP_URL" not in message and "POSTHOG_KEY" not in message


def test_parse_modes():
    assert parse_modes("crm:install, vault:bogus,:skip,x") == {"crm": "install"}


def test_app_builder_examples_match_the_catalog_sent_to_the_agent():
    catalog = [c for c in CATALOG if c["id"] in {"gate", "openhands", "bolt"}]
    dataset = Path(__file__).resolve().parents[3] / "evals/stack.plan/dataset.jsonl"
    cases = {c["description"]: c["vars"] for c in map(json.loads, dataset.read_text().splitlines())}
    for name in ("app-builder-choice", "install-both-app-builders"):
        case = cases[name]
        request = case["input"].split("\n\nRequest:\n")[1]
        assert case["input"] == plan_input(catalog, {}, request)
        answer = case["recorded_output"]
        draft = parse_plan(answer, CATALOG, {})
        assert draft is not None
        if name == "app-builder-choice":
            assert "OpenHands" in draft[0] and "bolt.diy" in draft[0]
            assert draft[1] == []
        else:
            assert [a["component"] for a in draft[1]] == ["gate", "openhands", "bolt"]
            assert parse_plan(answer, CATALOG, {"gate": "install"}) == (draft[0], draft[1][1:])


@pytest.mark.parametrize(
    "invalid",
    [
        {"component": "docmost", "mode": "install"},
        {"component": "core", "mode": "skip"},
        {"component": "postgres", "mode": "connect"},
        {"component": "smtp", "mode": "connect"},
        {"component": "langfuse", "mode": "install"},
        {"component": "crm", "mode": "unsupported"},
        {"component": "crm", "mode": "install"},  # conflicts with connect
    ],
)
def test_parse_plan_does_not_offer_an_incomplete_plan_to_the_operator(invalid: dict[str, str]):
    answer = json.dumps(
        {
            "reply": "Installs Docmost and connects Twenty.",
            "actions": [
                {"component": "crm", "mode": "connect"},
                invalid,
            ],
        }
    )
    assert parse_plan(answer, CATALOG, parse_modes(MODES)) is None


@pytest.mark.parametrize(
    "answer",
    [
        '{"reply":"Both.","actions":[{"component":"docmost","mode":"install"}],'
        '"actions":[{"component":"crm","mode":"connect"}]}',
        '[{"reply":"Connect CRM.","actions":[{"component":"crm","mode":"connect"}]}]',
        '{"reply":{"text":"Connect CRM."},"actions":[{"component":"crm","mode":"connect"}]}',
        '{"reply":"Both.","actions":[{"component":"docmost","component":"crm","mode":"connect"}]}',
        'Sure: {"reply":"Connect CRM.","actions":[{"component":"crm","mode":"connect"}]}',
        '{"reply":"Connect CRM.","actions":[{"component":"crm","mode":"connect","bad":NaN}]}',
    ],
)
def test_parse_plan_rejects_ambiguous_json(answer: str):
    assert parse_plan(answer, CATALOG, parse_modes(MODES)) is None


def test_golden_assertion_rejects_a_response_the_worker_cannot_use():
    folder = Path(__file__).resolve().parents[3] / "evals/stack.plan"
    config = json.loads((folder / "promptfooconfig.json").read_text())
    assertion = next(a for a in config["defaultTest"]["assert"] if a["metric"] == "plan_contract")
    assert assertion["type"] == "python" and "plan_contract" in config["gate"]["requiredMetrics"]
    check = run_path(str(folder / assertion["value"].removeprefix("file://")))["get_assert"]
    case = json.loads((folder / "dataset.jsonl").read_text().splitlines()[0])["vars"]
    output = case["recorded_output"]
    assert check(output, {"vars": case}) is True
    assert check(f"Proposed changes: {output}", {"vars": case}) is False


@pytest.fixture(scope="session")
async def s3() -> AsyncIterator[S3]:
    s3 = S3(
        endpoint=settings.S3_ENDPOINT,
        region=settings.S3_REGION,
        access_key=settings.S3_ACCESS_KEY_ID,
        secret_key=settings.S3_SECRET_ACCESS_KEY,
        bucket=settings.AI_CONTENT_BUCKET,
    )
    await s3.ensure_bucket()
    yield s3
    await s3.close()


async def new_plan(pool: asyncpg.Pool, request: str) -> tuple[str, str]:
    user = str(uuid.uuid4())
    await pool.execute(
        'insert into "user" (id, name, email, email_verified) values ($1, $1, $2, true)',
        user,
        f"{user}@example.com",
    )
    plan = await pool.fetchval(
        "insert into stack_plans (request, stack_version, created_by) values ($1, $2, $3)"
        " returning id::text",
        request,
        f"{'a' * 64}\n{MODES}",
        user,
    )
    return plan, user


@pytest.mark.parametrize(("wiki_component", "status"), [("wiki", "ready"), ("docmost", "failed")])
async def test_plan_activity_writes_the_checked_plan_once(
    pool: asyncpg.Pool, s3: S3, wiki_component: str, status: str
):
    seen: list[str] = []
    actions = [
        {"component": wiki_component, "mode": "install"},
        {"component": "crm", "mode": "connect"},
    ]

    async def provider(
        model: str, messages: Sequence[Message], max_tokens: int, _tools: object = ()
    ) -> Completion:
        seen.append(messages[1].content)
        answer = {
            "reply": "Installs Docmost and connects Twenty.",
            "actions": actions,
        }
        return Completion(json.dumps(answer), model, 100, 20)

    org = await new_org(pool)
    ai = Gateway(
        pool=pool,
        s3=s3,
        contour="eu",
        registry={("fake", "m"): AllowedModel(frozenset({"stack.plan"}), None, unmetered=True)},
        providers={"fake": provider},
        retention_days=30,
    )
    acts = StackActivities(
        pool=pool, ai=ai, model=ModelChoice("fake", "m"), ai_org_id=org, catalog=CATALOG
    )
    plan, user = await new_plan(pool, "Install Docmost and connect our Twenty.")
    assert await acts.plan(StackPlan(plan)) == status
    assert await acts.plan(StackPlan(plan)) == status  # retry: no second call
    assert len(seen) == 1 and "Install Docmost" in seen[0] and '"crm": "skip"' in seen[0]
    row: Any = await pool.fetchrow("select * from stack_plans where id = $1", plan)
    assert row["status"] == status
    assert json.loads(row["actions"]) == (actions if status == "ready" else [])
    assert row["reply"] == (
        "Installs Docmost and connects Twenty."
        if status == "ready"
        else "Could not make a plan. Ask again in other words."
    )
    assert row["ai_call_id"] is not None
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("select set_config('app.org_id', $1, true)", org)
        call = await conn.fetchrow("select purpose, actor_id from ai_calls where org_id = $1", org)
    assert call is not None and (call["purpose"], call["actor_id"]) == ("stack.plan", user)


async def test_plan_activity_without_an_org_uses_the_console_org(pool: asyncpg.Pool, s3: S3):
    async def provider(
        model: str, messages: Sequence[Message], max_tokens: int, _tools: object = ()
    ) -> Completion:
        return Completion('{"reply": "Nothing to change.", "actions": []}', model, 10, 5)

    ai = Gateway(
        pool=pool,
        s3=s3,
        contour="eu",
        registry={("fake", "m"): AllowedModel(frozenset({"stack.plan"}), None, unmetered=True)},
        providers={"fake": provider},
        retention_days=30,
    )
    for _ in range(2):  # made once, then reused
        acts = StackActivities(
            pool=pool, ai=ai, model=ModelChoice("fake", "m"), ai_org_id="", catalog=CATALOG
        )
        plan, _ = await new_plan(pool, "Anything to add?")
        assert await acts.plan(StackPlan(plan)) == "ready"
        assert acts.ai_org_id == "operator-console"
    assert (
        await pool.fetchval("select count(*) from organization where slug = 'operator-console'")
        == 1
    )


async def test_plan_activity_off_without_a_model(pool: asyncpg.Pool):
    acts = StackActivities(pool=pool, ai=None, model=None, ai_org_id="", catalog=CATALOG)
    plan, _ = await new_plan(pool, "We need a CRM")
    assert await acts.plan(StackPlan(plan)) == "off"
    row: Any = await pool.fetchrow("select status, reply from stack_plans where id = $1", plan)
    assert row["status"] == "off" and "Model section on the Stack page" in row["reply"]
    await acts.failed(StackPlan(plan))  # only a drafting row changes
    assert await pool.fetchval("select status from stack_plans where id = $1", plan) == "off"


async def test_plan_activity_uses_the_model_connected_in_the_console(pool: asyncpg.Pool, s3: S3):
    async def provider(
        model: str, messages: Sequence[Message], max_tokens: int, _tools: object = ()
    ) -> Completion:
        return Completion('{"reply": "Nothing to change.", "actions": []}', model, 10, 5)

    ai = Gateway(
        pool=pool,
        s3=s3,
        contour="eu",
        registry={("fake", "m"): AllowedModel(frozenset({"stack.plan"}), None, unmetered=True)},
        providers={"fake": provider},
        retention_days=30,
    )
    acts = StackActivities(pool=pool, ai=ai, model=None, ai_org_id="", catalog=CATALOG)
    await pool.execute("delete from platform_ai")
    plan, _ = await new_plan(pool, "Anything to add?")
    assert await acts.plan(StackPlan(plan)) == "off"
    await pool.execute("insert into platform_ai (provider, model) values ('fake', 'm')")
    try:
        plan, _ = await new_plan(pool, "Anything to add?")
        assert await acts.plan(StackPlan(plan)) == "ready"
    finally:
        await pool.execute("delete from platform_ai")
