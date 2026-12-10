"""The stack plan response contract, shared by the worker and the golden evaluation."""

import json
import re
from typing import Any, cast


def _unique_object(pairs: list[tuple[str, object]]) -> dict[str, object]:
    fields = dict(pairs)
    if len(fields) != len(pairs):
        raise ValueError("duplicate JSON fields")
    return fields


def _reject_constant(_: str) -> None:
    raise ValueError("non-finite JSON number")


def parse_plan(
    text: str, catalog: list[dict[str, Any]], modes: dict[str, str]
) -> tuple[str, list[dict[str, str]]] | None:
    """Parse a complete catalog plan, omitting duplicate and unchanged actions."""
    fenced = re.fullmatch(r"```(?:json)?\s*\n(.*?)\n```", text.strip(), re.IGNORECASE | re.DOTALL)
    try:
        get: object = json.loads(
            fenced.group(1) if fenced else text,
            object_pairs_hook=_unique_object,
            parse_constant=_reject_constant,
        )
    except ValueError:
        return None
    if not isinstance(get, dict):
        return None
    draft = cast(dict[str, object], get)
    reply = draft.get("reply")
    if not isinstance(reply, str) or not reply.strip():
        return None
    by_id = {c["id"]: c for c in catalog}
    raw = draft.get("actions")
    if not isinstance(raw, list):
        return None
    seen: dict[str, str] = {}
    for item in cast(list[object], raw):
        if not isinstance(item, dict):
            return None
        a = cast(dict[str, object], item)
        component, mode = str(a.get("component")), str(a.get("mode"))
        c = by_id.get(component)
        if c is None or mode not in c["modes"] or seen.setdefault(component, mode) != mode:
            return None
    actions = [
        {"component": component, "mode": mode}
        for component, mode in seen.items()
        if modes.get(component, "skip") != mode
    ]
    return reply.strip()[:2000], actions
