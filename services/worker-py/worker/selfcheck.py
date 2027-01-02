"""Post-deploy checks that a connected or installed component works (docs/setup.md, ADR 0032).

`pnpm run infra -- verify` runs them inside the worker container on the server:
  python -m worker.selfcheck s3            put, read back and delete one object in S3_BUCKET
  python -m worker.selfcheck smtp [to]     one test mail from MAIL_FROM (to MAIL_FROM by default)
  python -m worker.selfcheck linear       read the authenticated viewer and configured team
  python -m worker.selfcheck twenty       verify authenticated read access to Twenty's people API
  python -m worker.selfcheck langfuse     check health and read back one content-free OTLP span
  python -m worker.selfcheck llm [org_id]  a one-token call through Gateway.call_llm, purpose
                                           project.summary, the model of AI_PROJECT_SUMMARY_*
Prints one line, never a value or a reply. Exit 0 = ok, 1 = failed, 3 = skipped (not configured).
The LLM call is a real, logged call (ai_calls) billed to the organization given, or to
SUPPORT_AI_ORG_ID; a fresh install has none yet, so it is skipped until you pass one.
"""

from __future__ import annotations

import asyncio
import os
import sys
import uuid
from email.utils import parseaddr
from typing import TYPE_CHECKING

from worker import settings
from worker.s3 import S3

if TYPE_CHECKING:
    import asyncpg

    from worker.ai import Gateway

SKIP = 3


class Skipped(Exception):
    pass


class CheckFailed(Exception):
    """An operator-facing diagnostic that contains no provider data."""


def _s3() -> S3:
    return S3(
        endpoint=settings.S3_ENDPOINT,
        region=settings.S3_REGION,
        access_key=settings.S3_ACCESS_KEY_ID,
        secret_key=settings.S3_SECRET_ACCESS_KEY,
        bucket=settings.S3_BUCKET,
    )


async def check_s3(s3: S3) -> str:
    key = f"selfcheck/{uuid.uuid4()}"
    body = uuid.uuid4().bytes
    await s3.ensure_bucket()
    await s3.put(key, body, "application/octet-stream")
    try:
        if await s3.get(key) != body:
            raise RuntimeError("read back a different object")
    finally:
        await s3.delete(key)
    return f"put, get and delete in bucket {s3.bucket}"


async def check_smtp(to: str | None) -> str:
    from worker.mail import SendEmail, build_message, deliver, parse_smtp_url

    if not settings.SMTP_URL or not settings.MAIL_FROM:
        raise Skipped("SMTP_URL / MAIL_FROM not set")
    to = to or parseaddr(settings.MAIL_FROM)[1]
    email = SendEmail(
        kind="selfcheck",
        to=to,
        subject="Self-check: mail delivery works",
        html="<p>Sent by <code>python -m worker.selfcheck smtp</code>.</p>",
        text="Sent by python -m worker.selfcheck smtp.",
    )
    msg = build_message(email, settings.MAIL_FROM)
    await asyncio.to_thread(deliver, parse_smtp_url(settings.SMTP_URL), msg)
    return "test mail accepted by the SMTP server"


def _send_span() -> str:
    from opentelemetry.exporter.otlp.proto.http.trace_exporter import OTLPSpanExporter
    from opentelemetry.sdk.resources import Resource
    from opentelemetry.sdk.trace import TracerProvider
    from opentelemetry.sdk.trace.export import SimpleSpanProcessor

    # The worker's exporter settings, without an AI call. Setup also pipes this file into workers
    # of older releases, so it uses only what they have.
    provider = TracerProvider(resource=Resource({"service.name": "worker"}))
    provider.add_span_processor(SimpleSpanProcessor(OTLPSpanExporter(timeout=10)))
    try:
        with provider.get_tracer("worker").start_as_current_span("orgfold.selfcheck") as span:
            return f"{span.get_span_context().trace_id:032x}"
    finally:
        provider.shutdown()


async def check_langfuse() -> str:
    import httpx2

    base = f"{settings.LANGFUSE_HOST}/api/public"
    if not (
        settings.LANGFUSE_HOST
        and settings.LANGFUSE_PUBLIC_KEY
        and settings.LANGFUSE_SECRET_KEY
        and f"{base}/otel/v1/traces" == settings.OTEL_TRACES_ENDPOINT
    ):
        raise CheckFailed("Check the Langfuse host, project keys and worker trace endpoint.")
    auth = httpx2.BasicAuth(settings.LANGFUSE_PUBLIC_KEY, settings.LANGFUSE_SECRET_KEY)
    async with httpx2.AsyncClient(timeout=10, follow_redirects=False) as http:
        (await http.get(f"{base}/health")).raise_for_status()
        trace_id = await asyncio.to_thread(_send_span)
        # Ingestion is asynchronous. Retry only the read, never the submission.
        for _ in range(30):
            response = await http.get(
                f"{base}/v2/observations",
                params={"traceId": trace_id, "fields": "core", "limit": 1},
                auth=auth,
            )
            response.raise_for_status()
            if any(row.get("traceId") == trace_id for row in response.json()["data"]):
                return "synthetic trace received"
            await asyncio.sleep(1)
    raise CheckFailed("Langfuse did not return the test trace. Check ingestion and project access.")


async def check_llm(ai: Gateway, org_id: str, provider: str, model: str) -> str:
    from worker import prompts
    from worker.activities import SUMMARY_PROMPT, SUMMARY_PURPOSE
    from worker.ai import Message

    prompt = prompts.load(*SUMMARY_PROMPT)
    result = await ai.call_llm(
        SUMMARY_PURPOSE,
        [Message("system", prompt.text), Message("user", "Self-check. Answer: ok")],
        model=model,
        provider=provider,
        org_id=org_id,
        actor_id=None,
        prompt_template_id=prompt.id,
        prompt_template_version=prompt.version,
        max_tokens=1,
    )
    return f"{provider}/{model} answered (ai_calls {result.call_id})"


def _gateway(pool: asyncpg.Pool) -> Gateway:
    from worker.ai import Gateway, load_registry
    from worker.billing import load_plans
    from worker.providers import load_providers, providers_from_config

    configs = load_providers(
        settings.AI_MODELS_FILE,
        os.environ,
        cli_url=settings.LLM_CLI_URL,
        cli_token=settings.LLM_CLI_TOKEN,
        timeout=settings.AI_REQUEST_TIMEOUT_SECONDS,
        cli_timeout=settings.AI_CLI_TIMEOUT_SECONDS,
    )
    s3 = S3(
        endpoint=settings.S3_ENDPOINT,
        region=settings.S3_REGION,
        access_key=settings.S3_ACCESS_KEY_ID,
        secret_key=settings.S3_SECRET_ACCESS_KEY,
        bucket=settings.AI_CONTENT_BUCKET,
    )
    return Gateway(
        pool=pool,
        s3=s3,
        contour=settings.AI_CONTOUR,
        registry=load_registry(settings.AI_MODELS_FILE, settings.AI_CONTOUR),
        providers=providers_from_config(configs),
        provider_configs=configs,
        retention_days=settings.AI_CONTENT_RETENTION_DAYS,
        plans=load_plans(settings.PLANS_FILE),
    )


async def run(check: str, arg: str | None) -> str:
    if check == "s3":
        s3 = _s3()
        try:
            return await check_s3(s3)
        finally:
            await s3.close()
    if check == "smtp":
        return await check_smtp(arg)
    if check == "langfuse":
        return await check_langfuse()
    if check == "linear":
        import httpx2

        from worker.tracker import Linear, TrackerError

        if settings.TRACKER != "linear" or not (
            settings.LINEAR_TEAM_ID and settings.LINEAR_API_KEY
        ):
            raise CheckFailed("Configure Linear and its team UUID and API key.")
        async with httpx2.AsyncClient(timeout=15, follow_redirects=False) as http:
            try:
                await Linear(settings.LINEAR_TEAM_ID, settings.LINEAR_API_KEY, http).identity()
            except TrackerError as error:
                message = {
                    401: "Check the Linear API key.",
                    403: "Check the key's Read permission and team scope in Linear.",
                    429: "Linear rate limit reached. Retry later.",
                }.get(
                    error.status or 0,
                    "Check the team UUID, key permissions and Linear availability.",
                )
                raise CheckFailed(message) from None
        return "authenticated viewer and team are reachable"
    if check == "twenty":
        import httpx2

        from worker.crm import Twenty

        if not (settings.TWENTY_API_URL and settings.TWENTY_API_KEY):
            raise ValueError("Twenty CRM is not configured")
        async with httpx2.AsyncClient(timeout=15, follow_redirects=False) as http:
            await Twenty(
                settings.TWENTY_API_URL, settings.TWENTY_API_KEY, http
            ).check_people_access()
        return "authenticated people API is reachable"
    if check == "llm":
        provider, model = settings.AI_PROJECT_SUMMARY_PROVIDER, settings.AI_PROJECT_SUMMARY_MODEL
        if not (settings.AI_CONTOUR and provider and model):
            raise Skipped("AI_CONTOUR / AI_PROJECT_SUMMARY_PROVIDER / _MODEL not set")
        org_id = arg or settings.SUPPORT_AI_ORG_ID
        if not org_id:
            raise Skipped("no organization: sign up, then `pnpm run infra -- verify --org <id>`")
        import asyncpg

        pool = await asyncpg.create_pool(settings.DATABASE_URL)
        try:
            ai = _gateway(pool)
            await ai.s3.ensure_bucket()
            return await check_llm(ai, org_id, provider, model)
        finally:
            await pool.close()
    raise SystemExit(
        "usage: python -m worker.selfcheck s3 | smtp [to] | linear | twenty | langfuse "
        "| llm [org_id]"
    )


def main(argv: list[str]) -> int:
    check, arg = [*argv, ""][0], (argv[1:] or [None])[0]
    try:
        print(f"{check}: ok, {asyncio.run(run(check, arg))}")
        return 0
    except Skipped as err:
        print(f"{check}: skipped, {err}")
        return SKIP
    except CheckFailed as err:
        print(f"{check}: FAILED, {err}", file=sys.stderr)
        return 1
    except Exception as err:  # one line for the operator: the class only, never values
        print(f"{check}: FAILED, {type(err).__name__}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
