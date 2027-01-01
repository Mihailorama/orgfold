"""Service desk triage (docs/support.md, docs/adr/0013-service-desk-chatwoot.md).

Tickets live in Chatwoot, backlog items in the tracker (worker/tracker.py, Plane by default). We
store neither: the conversation <-> issue link is the conversation URL written into the issue (body
or "+1" comment) plus the `tracker_issue_url` custom attribute on the conversation. The bot only
writes private notes; it never answers a customer on its own (except the opt-in "resolved"
message, SUPPORT_NOTIFY_ON_CLOSE=true|release).
"""

import asyncio
import hashlib
import json
import logging
import re
from dataclasses import dataclass
from typing import TYPE_CHECKING, Any

import httpx2
from temporalio import activity

from worker import pii, prompts, settings
from worker.activities import ModelChoice
from worker.ai import Gateway, Message
from worker.tracker import GitHub, Item, Tracker, obj

if TYPE_CHECKING:
    from worker.telegram import TelegramActivities

log = logging.getLogger(__name__)

PURPOSE = "support.triage"
# prompts/support.triage/*.v1.md. New prompt text = new file + bump the version here.
TRIAGE_PROMPT = ("support.triage/system", 1)
DUPLICATE_PROMPT = ("support.triage/duplicate", 1)
CATEGORIES = ("question", "bug", "feature_request", "billing", "spam")
# Filed categories -> tracker producer (config/tracker.json: labels, Plane state or Intake).
FILED = {"bug": "support-bug", "feature_request": "support-feature-request"}
# The conversation URL is the link: it survives tracker HTML sanitizers and humans can click it.
CONVERSATION_URL = re.compile(
    r"""(?:^|[\s<>("'])(https?://[^\s/<>?#"']+)/app/accounts/(\d+)/conversations/(\d+)\b"""
)
# Widget context (apps/web/src/lib/support.ts) that is copied into the issue.
CONTEXT_KEYS = ("request_kind", "org_id", "page", "replay_url", "trace_id")
RESOLVED_MESSAGE = (
    "Good news: the problem you reported has been resolved. Thank you for letting us know!"
)


@dataclass(frozen=True)
class SupportConversation:
    """Workflow input. Contract with apps/api/src/temporal.ts (ids only, no content)."""

    accountId: int
    conversationId: int
    deskId: str = ""  # absent in pre-upgrade histories


@dataclass(frozen=True)
class SupportIssueClosed:
    """Workflow input. Contract with apps/api/src/temporal.ts."""

    tracker: str  # github | plane
    issueId: str
    release: str = ""  # tag from the "Released in vX.Y.Z" comment (GitHub or Plane), "" for a close
    author: str = ""  # Plane: the release comment's author; only our own token's comments count


@dataclass(frozen=True)
class Triage:
    category: str
    title: str
    summary: str
    search: str
    answer: str


def triage_input(kind_hint: str, transcript: str) -> str:
    """The user message; evals/support.triage stores exactly this as `input`."""
    return f"Kind picked in the widget: {kind_hint}\n\nConversation:\n{transcript}"


def scrub(value: object, limit: int = 300) -> str:
    """PII redacted with Presidio (worker/pii.py), then cut. CPU-bound: call it off the loop."""
    return pii.redact(str(value))[:limit]


def parse_triage(text: str) -> Triage | None:
    """The model's JSON answer, or None if it is not usable."""
    match = re.search(r"\{.*\}", text, re.DOTALL)
    try:
        get = obj(json.loads(match.group(0)) if match else None)
    except json.JSONDecodeError:
        return None
    if get.get("category") not in CATEGORIES:
        return None
    return Triage(
        category=str(get["category"]),
        title=scrub(get.get("title", ""), 120).strip() or "Support request",
        summary=scrub(get.get("summary", ""), 2000).strip(),
        search=scrub(get.get("search", ""), 200).strip(),
        answer=str(get.get("answer", "")).strip(),
    )


def desk_origins(public_url: str) -> tuple[str, ...]:
    public = httpx2.URL(public_url)
    origin = f"{public.scheme}://{public.netloc.decode()}"
    installed = settings.CHATWOOT_INSTALL_ORIGINS
    return installed if origin in installed else (origin,)


def linked_conversations(texts: list[str], public_url: str) -> list[SupportConversation]:
    origins = {httpx2.URL(url) for url in desk_origins(public_url)}
    found: set[tuple[int, int]] = set()
    for text in texts:
        for origin, account, conversation in CONVERSATION_URL.findall(text):
            try:
                if httpx2.URL(origin) in origins:
                    found.add((int(account), int(conversation)))
            except (httpx2.InvalidURL, ValueError):
                continue
    return [SupportConversation(a, c) for a, c in sorted(found)]


class Chatwoot:
    """The few Chatwoot application API calls we need (header `api_access_token`)."""

    def __init__(self, url: str, token: str, public_url: str, http: httpx2.AsyncClient) -> None:
        self.url, self.public_url, self.http = url.rstrip("/"), public_url.rstrip("/"), http
        self.origins = desk_origins(public_url)
        self.headers = {"api_access_token": token}

    def owns(self, desk_id: str) -> bool:
        if desk_id:
            return any(hashlib.sha256(url.encode()).hexdigest() == desk_id for url in self.origins)
        return (
            not settings.CHATWOOT_LEGACY_ORIGIN or settings.CHATWOOT_LEGACY_ORIGIN in self.origins
        )

    def link(self, c: SupportConversation) -> str:
        return f"{self.public_url}/app/accounts/{c.accountId}/conversations/{c.conversationId}"

    async def _call(self, method: str, c: SupportConversation, path: str = "", **body: Any) -> Any:
        url = f"{self.url}/api/v1/accounts/{c.accountId}/conversations/{c.conversationId}{path}"
        res = await self.http.request(method, url, headers=self.headers, json=body or None)
        res.raise_for_status()
        return res.json()

    async def conversation(self, c: SupportConversation) -> dict[str, Any]:
        return await self._call("GET", c)

    async def customer_messages(self, c: SupportConversation) -> list[str]:
        payload: list[dict[str, Any]] = (await self._call("GET", c, "/messages"))["payload"]
        # message_type 0 = incoming (from the customer); private notes are never customer text.
        return [
            str(m["content"])
            for m in payload
            if m.get("message_type") == 0 and not m.get("private") and m.get("content")
        ]

    async def set_attributes(self, c: SupportConversation, attrs: dict[str, str]) -> None:
        await self._call("POST", c, "/custom_attributes", custom_attributes=attrs, merge=True)

    async def note(self, c: SupportConversation, text: str) -> None:
        await self._call(
            "POST", c, "/messages", content=text, message_type="outgoing", private=True
        )

    async def reply(self, c: SupportConversation, text: str) -> None:
        await self._call("POST", c, "/messages", content=text, message_type="outgoing")


class SupportActivities:
    def __init__(
        self,
        *,
        chatwoot: Chatwoot | None,
        tracker: Tracker,
        ai: Gateway | None,
        model: ModelChoice | None,
        ai_org_id: str,
        notify: str = "",
        telegram: "TelegramActivities | None" = None,
    ) -> None:
        self.chatwoot, self.tracker, self.telegram = chatwoot, tracker, telegram
        self.ai, self.model, self.ai_org_id = ai, model, ai_org_id
        self.notify = notify  # "" | "close" | "release": when the customer hears it is resolved

    async def _llm(self, c: SupportConversation, prompt_ref: tuple[str, int], user: str) -> str:
        assert self.ai is not None and self.model is not None
        prompt = prompts.load(*prompt_ref)
        result = await self.ai.call_llm(
            PURPOSE,
            [Message("system", prompt.text), Message("user", user)],
            model=self.model.model,
            provider=self.model.provider,
            org_id=self.ai_org_id,
            actor_id=f"chatwoot:{c.accountId}/{c.conversationId}",
            prompt_template_id=prompt.id,
            prompt_template_version=prompt.version,
            max_tokens=1500,
        )
        return result.text

    @activity.defn(name="support_triage")
    async def triage(self, c: SupportConversation) -> str:
        """Classifies the conversation, files or +1s a tracker item, writes one private note.

        Safe to retry: a finished triage leaves `support_category` on the conversation, and a
        created item is recorded in `tracker_issue_url` at once, so a retry does not file it again.
        ponytail: a crash between the note and the final attribute write repeats the note once.
        """
        cw = self.chatwoot
        if cw is None:
            log.info("dry run: CHATWOOT_URL/CHATWOOT_API_TOKEN unset, conversation %s", c)
            return "dry-run"
        # A queued activity may be retried after setup has switched desks.
        if not cw.owns(c.deskId):
            return "off"
        if self.ai is None or self.model is None or not self.ai_org_id:
            log.info("support triage off (no model or SUPPORT_AI_ORG_ID), conversation %s", c)
            return "off"
        conv = await cw.conversation(c)
        attrs = obj(conv.get("custom_attributes"))
        if attrs.get("support_category"):
            return str(attrs["support_category"])
        sender = obj(obj(conv.get("meta")).get("sender"))
        context = {**obj(sender.get("custom_attributes")), **attrs}  # conversation wins

        transcript = "\n\n".join(await cw.customer_messages(c))[:20_000]
        hint = await asyncio.to_thread(scrub, context.get("request_kind") or "none", 40)
        text = await self._llm(c, TRIAGE_PROMPT, triage_input(hint, transcript))
        t = await asyncio.to_thread(parse_triage, text)
        if t is None:
            await cw.note(c, "AI triage could not classify this conversation. Please triage it.")
            await cw.set_attributes(c, {"support_category": "unclassified"})
            return "unclassified"

        lines = [f"AI triage: **{t.category}** ({self.model.provider}/{self.model.model})"]
        if t.summary:
            lines.append(t.summary)
        done: dict[str, str] = {"support_category": t.category}
        if t.category in FILED:
            url = str(attrs.get("tracker_issue_url") or "")
            if not url:
                item, duplicate = await self._file(c, t, context)
                url = item.url
                if url:
                    await cw.set_attributes(c, {"tracker_issue_url": url})
                verb = "Added as +1 to the existing issue" if duplicate else "Filed"
                lines.append(f"{verb}: {url or f'(dry run, {self.tracker.name}) {t.title}'}")
            else:
                lines.append(f"Linked issue: {url}")
            if url:
                done["tracker_issue_url"] = url
        elif t.category == "question" and t.answer:
            lines.append(f"Draft answer (review before sending, not sent):\n\n{t.answer}")
        elif t.category == "billing":
            lines.append("Billing request: needs a human with access to the billing system.")
        elif t.category == "spam":
            lines.append("Looks like spam. Resolve the conversation if you agree.")
        await cw.note(c, "\n\n".join(lines))
        await cw.set_attributes(c, done)
        activity.logger.info("triaged conversation %s as %s", c, t.category)
        return t.category

    async def _file(
        self, c: SupportConversation, t: Triage, context: dict[str, Any]
    ) -> tuple[Item, bool]:
        """A "+1" comment on an open duplicate, or a new tracker item."""
        assert self.chatwoot is not None
        link = self.chatwoot.link(c)
        candidates = (await self.tracker.search(t.search))[:5] if t.search else []
        if candidates:
            listing = "\n".join(f"{n}. {i.title}" for n, i in enumerate(candidates, 1))
            answer = await self._llm(
                c,
                DUPLICATE_PROMPT,
                f"New request:\nTitle: {t.title}\nSummary: {t.summary}\n\nOpen issues:\n{listing}",
            )
            pick = re.search(r"\d+", answer)
            n = int(pick.group(0)) if pick else 0
            if 1 <= n <= len(candidates):
                dup = candidates[n - 1]
                await self.tracker.comment(
                    dup.ref, f"+1 user: {t.summary}\n\nSupport conversation: {link}"
                )
                if isinstance(self.tracker, GitHub):  # its return-path hook needs the label
                    await self.tracker.label(dup.ref, "support")
                return dup, True
        details = await asyncio.to_thread(
            lambda: [f"- {k}: {scrub(context[k])}" for k in CONTEXT_KEYS if context.get(k)]
        )
        body = "\n".join(
            [
                t.summary,
                "",
                f"- Category: {t.category}",
                f"- Support conversation: {link}",
                *details,
                "",
                "---",
                "For the agent: filed by the support triage (docs/support.md). The conversation",
                "link is how the reporter is told when this closes; keep it in the issue.",
            ]
        )
        return await self.tracker.create(FILED[t.category], t.title, body), False

    @activity.defn(name="support_issue_closed")
    async def issue_closed(self, e: SupportIssueClosed) -> int:
        """Writes a private note into every conversation linked from the closed item."""
        if e.tracker != self.tracker.name:
            log.info("ignored %s close event: tracker here is %s", e.tracker, self.tracker.name)
            return 0
        if e.release and not await self.tracker.is_own(e.author):
            log.info("ignored release comment on %s: not by our integration user", e.issueId)
            return 0
        item = await self.tracker.read(e.issueId)
        # A release comment means shipped, whatever the state; a close event needs a closed item.
        if item is None or (not e.release and item.group == "open"):  # reopened since, or not ours
            return 0
        resolved = bool(e.release) or item.group == "completed"
        public_url = self.chatwoot.public_url if self.chatwoot else settings.CHATWOOT_PUBLIC_URL
        conversations = linked_conversations(item.texts, public_url)
        if e.release:
            note = f"Linked issue {item.url} is live in {e.release}."
        elif resolved:
            note = f"Linked issue {item.url} was resolved."
        else:
            note = f"Linked issue {item.url} was closed without a fix (not planned)."
        tell = resolved and self.notify == ("release" if e.release else "close")
        # Topics of the lite Telegram support (worker/telegram.py), linked the same way.
        topics = 0
        if self.telegram:
            topics = await self.telegram.notify_closed(
                item.texts, note, RESOLVED_MESSAGE if tell else ""
            )
        if self.chatwoot is None:
            log.info("dry run: would notify %d conversations", len(conversations))
            return len(conversations) + topics
        for c in conversations:
            await self.chatwoot.note(c, note)
            if tell:
                await self.chatwoot.reply(c, RESOLVED_MESSAGE)
        activity.logger.info("issue %s closed: notified %d conversations", e, len(conversations))
        return len(conversations) + topics
