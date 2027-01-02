"""`python -m worker.selfcheck` (pnpm run infra -- verify) against the compose S3, Mailpit and a
fake LLM provider through the real Gateway."""

import subprocess
import sys
import uuid
from collections.abc import Sequence
from decimal import Decimal

import asyncpg
import httpx2
import pytest
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import ReadableSpan
from opentelemetry.sdk.trace.export import SpanExportResult

from tests.conftest import new_org
from tests.test_mail import MAILPIT_URL
from worker import selfcheck, settings
from worker.ai import AllowedModel, Completion, Gateway, Message, Price
from worker.s3 import S3


async def test_s3_roundtrip(s3: S3) -> None:
    assert "put, get and delete" in await selfcheck.check_s3(s3)


def test_s3_command_does_not_load_the_model_gateway() -> None:
    result = subprocess.run(
        [
            sys.executable,
            "-c",
            "import sys; from worker import selfcheck; "
            "assert selfcheck.main(['s3']) == 0; assert 'litellm' not in sys.modules",
        ],
        capture_output=True,
        text=True,
        check=False,
        timeout=45,
    )
    assert result.returncode == 0, result.stderr


async def test_smtp_sends_one_mail() -> None:
    to = f"{uuid.uuid4()}@example.com"
    await selfcheck.check_smtp(to)
    async with httpx2.AsyncClient(base_url=MAILPIT_URL) as http:
        found = (await http.get("/api/v1/search", params={"query": f"to:{to}"})).json()
    assert found["messages"][0]["Subject"] == "Self-check: mail delivery works"


async def test_llm_one_token_call_is_logged(pool: asyncpg.Pool, s3: S3) -> None:
    seen: list[int] = []

    async def fake(
        model: str, messages: Sequence[Message], max_tokens: int, _tools: object = ()
    ) -> Completion:
        seen.append(max_tokens)
        return Completion("ok", model, 20, 1, "fake-1")

    gateway = Gateway(
        pool=pool,
        s3=s3,
        contour="eu",
        registry={
            ("fake", "fake-model"): AllowedModel(
                frozenset({"project.summary"}), Price(Decimal("0.001"), Decimal("0.002"), "USD")
            )
        },
        providers={"fake": fake},
        retention_days=30,
    )
    org_id = await new_org(pool)
    assert "fake/fake-model answered" in await selfcheck.check_llm(
        gateway, org_id, "fake", "fake-model"
    )
    assert seen == [1]
    async with pool.acquire() as conn, conn.transaction():
        await conn.execute("select set_config('app.org_id', $1, true)", org_id)
        assert await conn.fetchval("select count(*) from ai_calls where status = 'ok'") == 1


def test_unconfigured_is_skipped(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "AI_CONTOUR", "")
    assert selfcheck.main(["llm"]) == selfcheck.SKIP
    monkeypatch.setattr(settings, "SMTP_URL", "")
    assert selfcheck.main(["smtp"]) == selfcheck.SKIP


@pytest.mark.parametrize(
    ("status", "payload", "expected", "diagnostic"),
    [
        (
            200,
            {
                "data": {
                    "viewer": {"id": "fixture-user"},
                    "team": {"id": "fixture-team", "key": "APP"},
                }
            },
            0,
            "authenticated viewer and team are reachable",
        ),
        (401, {"private": "upstream-value"}, 1, "Check the Linear API key"),
        (403, {"private": "upstream-value"}, 1, "Check the key's Read permission and team scope"),
        (429, {"private": "upstream-value"}, 1, "Linear rate limit reached"),
        (200, {"errors": [{"message": "upstream-value"}]}, 1, "Check the team UUID"),
        (
            200,
            {"data": {"viewer": {"id": True}, "team": {"id": "fixture-team", "key": "APP"}}},
            1,
            "Check the team UUID",
        ),
        (
            200,
            {
                "data": {
                    "viewer": {"id": "fixture-user"},
                    "team": {"id": "fixture-team", "key": ["APP"]},
                }
            },
            1,
            "Check the team UUID",
        ),
        (302, {"private": "upstream-value"}, 1, "Check the team UUID"),
    ],
)
def test_connected_linear_selfcheck(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    status: int,
    payload: object,
    expected: int,
    diagnostic: str,
) -> None:
    monkeypatch.setattr(settings, "TRACKER", "linear")
    monkeypatch.setattr(settings, "LINEAR_TEAM_ID", "fixture-team")
    monkeypatch.setattr(settings, "LINEAR_API_KEY", "fixture-token")
    requested: list[httpx2.Request] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        requested.append(request)
        return httpx2.Response(
            status, json=payload, headers={"Location": "https://other.example.test"}
        )

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    def make_client(*, timeout: int, follow_redirects: bool) -> httpx2.AsyncClient:
        assert timeout > 0 and not follow_redirects
        return client

    monkeypatch.setattr(httpx2, "AsyncClient", make_client)

    assert selfcheck.main(["linear"]) == expected
    [request] = requested
    assert request.url == "https://api.linear.app/graphql"
    assert request.headers["authorization"] == "fixture-token"
    assert b"query TrackerIdentity" in request.content and b"mutation" not in request.content
    stdout, stderr = capsys.readouterr()
    assert diagnostic in stdout + stderr
    assert all(
        v not in stdout + stderr for v in ["fixture-token", "fixture-team", "upstream-value"]
    )


def test_linear_selfcheck_does_not_contact_another_tracker(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    from worker.tracker import Plane

    async def unexpected_plane_request(**_options: str) -> None:
        pytest.fail("Linear verification must not contact Plane")

    monkeypatch.setattr(Plane, "connect", unexpected_plane_request)
    monkeypatch.setattr(settings, "TRACKER", "plane")
    for name in ("PLANE_API_URL", "PLANE_WORKSPACE", "PLANE_PROJECT_ID", "PLANE_API_TOKEN"):
        monkeypatch.setattr(settings, name, "unused-fixture")
    assert selfcheck.main(["linear"]) == 1
    assert "Configure Linear and its team UUID and API key" in capsys.readouterr().err


@pytest.mark.parametrize(
    ("status", "payload", "expected"),
    [
        (200, {"data": {"people": []}}, 0),
        (401, {}, 1),
        (200, {"ok": True}, 1),
        (200, {"data": {"people": [{"id": "unexpected-contact"}]}}, 1),
        (302, {}, 1),
    ],
)
def test_connected_twenty_selfcheck(
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    status: int,
    payload: object,
    expected: int,
) -> None:
    monkeypatch.setattr(settings, "TWENTY_API_URL", "https://twenty.example.test")
    monkeypatch.setattr(settings, "TWENTY_API_KEY", "fixture-token")
    requested: list[httpx2.Request] = []

    def respond(request: httpx2.Request) -> httpx2.Response:
        requested.append(request)
        return httpx2.Response(
            status, json=payload, headers={"Location": "https://other.example.test"}
        )

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    def make_client(*, timeout: int, follow_redirects: bool) -> httpx2.AsyncClient:
        assert timeout > 0 and not follow_redirects
        return client

    monkeypatch.setattr(httpx2, "AsyncClient", make_client)

    assert selfcheck.main(["twenty"]) == expected
    [request] = requested
    assert request.method == "GET"
    assert request.url.path == "/rest/people"
    assert request.headers["authorization"] == "Bearer fixture-token"
    assert request.url.params["filter"].startswith('id[eq]:"')
    stdout, stderr = capsys.readouterr()
    assert "fixture-token" not in stdout + stderr


def test_connected_twenty_is_required(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(settings, "TWENTY_API_URL", "https://twenty.example.test")
    monkeypatch.setattr(settings, "TWENTY_API_KEY", "")
    assert selfcheck.main(["twenty"]) == 1


@pytest.mark.parametrize("failure", ["health", "auth", "missing", None])
def test_langfuse_requires_health_and_one_matching_span(
    monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str], failure: str | None
) -> None:
    host = "https://traces.example.com"
    monkeypatch.setattr(settings, "LANGFUSE_HOST", host)
    monkeypatch.setattr(settings, "LANGFUSE_PUBLIC_KEY", "pk-lf-fixture")
    monkeypatch.setattr(settings, "LANGFUSE_SECRET_KEY", "sk-lf-fixture")
    monkeypatch.setattr(settings, "OTEL_TRACES_ENDPOINT", f"{host}/api/public/otel/v1/traces")
    spans: list[ReadableSpan] = []
    requests: list[httpx2.Request] = []

    def export(_: OTLPSpanExporter, batch: Sequence[ReadableSpan]) -> SpanExportResult:
        spans.extend(batch)
        return SpanExportResult.SUCCESS

    def respond(request: httpx2.Request) -> httpx2.Response:
        requests.append(request)
        if request.url.path == "/api/public/health":
            assert "authorization" not in request.headers
            return httpx2.Response(503 if failure == "health" else 200)
        assert request.url.path == "/api/public/v2/observations"
        assert request.headers["authorization"].startswith("Basic ")
        assert request.url.params["fields"] == "core"
        if failure == "auth":
            return httpx2.Response(401, text="private response")
        trace_id = request.url.params["traceId"]
        if len(requests) == 2 or failure == "missing":
            trace_id = "unrelated"
        return httpx2.Response(200, json={"data": [{"traceId": trace_id}]})

    async def no_wait(_: int) -> None:
        pass

    client = httpx2.AsyncClient(transport=httpx2.MockTransport(respond))

    def make_client(*, timeout: int, follow_redirects: bool) -> httpx2.AsyncClient:
        assert timeout > 0 and not follow_redirects
        return client

    monkeypatch.setattr(httpx2, "AsyncClient", make_client)
    monkeypatch.setattr(OTLPSpanExporter, "export", export)
    monkeypatch.setattr("asyncio.sleep", no_wait)
    assert selfcheck.main(["langfuse"]) == (1 if failure else 0)
    stdout, stderr = capsys.readouterr()
    assert "private response" not in stderr and "sk-lf-fixture" not in stdout + stderr
    assert requests[0].url.path == "/api/public/health"
    if failure == "health":
        assert not spans
    else:
        [span] = spans
        assert span.name == "orgfold.selfcheck" and not span.attributes and not span.events
        assert (
            span.context and f"{span.context.trace_id:032x}" == requests[-1].url.params["traceId"]
        )
