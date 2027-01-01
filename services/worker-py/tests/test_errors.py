from collections.abc import Sequence
from typing import Any, cast
from unittest.mock import AsyncMock, MagicMock

import pytest
from opentelemetry import trace
from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
from opentelemetry.sdk.trace import ReadableSpan, TracerProvider
from opentelemetry.sdk.trace.export import SpanExportResult

from worker import ai, settings
from worker.__main__ import setup_tracing
from worker.errors import scrub
from worker.mcp import McpConfig, Toolbox


async def test_provider_error_is_private_on_every_exported_span(monkeypatch: pytest.MonkeyPatch):
    marker = "private-provider-reply"
    exported: list[ReadableSpan] = []
    providers: list[TracerProvider] = []

    def export(_: OTLPSpanExporter, spans: Sequence[ReadableSpan]) -> SpanExportResult:
        exported.extend(spans)
        return SpanExportResult.SUCCESS

    monkeypatch.setattr(OTLPSpanExporter, "export", export)
    monkeypatch.setattr(settings, "OTEL_ENDPOINT", "")
    monkeypatch.setattr(settings, "OTEL_TRACES_ENDPOINT", "https://traces.example.com")
    monkeypatch.setattr(trace, "set_tracer_provider", providers.append)
    setup_tracing()
    [provider] = providers
    monkeypatch.setattr(ai, "tracer", provider.get_tracer("worker.ai"))
    mcp = McpConfig(keys={})
    monkeypatch.setattr(ai, "is_enabled", AsyncMock(return_value=True))
    monkeypatch.setattr(ai, "toolbox", AsyncMock(return_value=Toolbox(mcp)))
    monkeypatch.setattr(ai, "ensure_org_active", AsyncMock())
    gateway = ai.Gateway(
        pool=MagicMock(),
        s3=AsyncMock(bucket="test"),
        contour="eu",
        registry={("fake", "model"): ai.AllowedModel(frozenset({"test"}), None, unmetered=True)},
        providers={"fake": AsyncMock(side_effect=TimeoutError(marker))},
        retention_days=1,
        mcp=mcp,
    )
    monkeypatch.setattr(gateway, "_write", AsyncMock())
    try:
        with (
            pytest.raises(TimeoutError, match=marker),
            provider.get_tracer("temporalio").start_as_current_span("activity"),
            provider.get_tracer("instrumentation").start_as_current_span(
                "status-only", record_exception=False
            ),
        ):
            await gateway.call_llm(
                "test",
                [],
                model="model",
                provider="fake",
                org_id="org",
                actor_id=None,
                prompt_template_id="test",
                prompt_template_version="1",
                max_tokens=1,
                mcp_tools=True,
            )
    finally:
        provider.shutdown()
    assert {s.name for s in exported} == {
        "activity",
        "status-only",
        "invoke_agent test",
        "chat model",
    }
    for span in exported:
        assert marker not in span.to_json()
        assert span.status.status_code == trace.StatusCode.ERROR
        assert span.status.description is None
        if span.name != "status-only":
            assert any(
                (e.attributes or {}).get("exception.type") == "TimeoutError" for e in span.events
            )


def test_scrub_drops_pii_and_locals_and_adds_trace_id() -> None:
    event: dict[str, Any] = {
        "request": {"data": "secret"},
        "user": {"email": "a@example.com"},
        "extra": {"prompt": "x"},
        "exception": {
            "values": [{"stacktrace": {"frames": [{"function": "f", "vars": {"p": 1}}]}}]
        },
    }
    with TracerProvider().get_tracer("t").start_as_current_span("s") as span:
        out = cast("dict[str, Any]", scrub(cast("Any", event), {}))
        trace_id = f"{span.get_span_context().trace_id:032x}"
    assert "request" not in out and "user" not in out and "extra" not in out
    assert "vars" not in out["exception"]["values"][0]["stacktrace"]["frames"][0]
    assert out["tags"]["trace_id"] == trace_id
    assert out["contexts"]["trace"]["trace_id"] == trace_id
