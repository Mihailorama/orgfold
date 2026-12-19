"""Validate the response with the same parser used before presenting a plan to the operator."""

import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "services/worker-py"))
from worker.stack_draft import parse_plan


def get_assert(output, context):
    prompt = context["vars"]["input"]
    catalog, rest = prompt.removeprefix("Catalog:\n").split(
        "\n\nHow each component runs now:\n", 1
    )
    modes, _ = rest.split("\n\nRequest:\n", 1)
    return parse_plan(output, json.loads(catalog), json.loads(modes)) is not None
