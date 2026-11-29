"""ORGFOLD-142. Check the managed seat's model without calling company tools."""

import argparse
import json
import os
import sys
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def main(
    config_path: Path = Path("/etc/hermes/config.yaml"), *, allow_http: bool = False
) -> int:
    try:
        model = json.loads(config_path.read_text(encoding="utf-8"))["model"]
        base = model["base_url"]
        if not isinstance(base, str):
            raise TypeError("invalid model base URL")
        url = urlsplit(base)
        key = os.environ["HERMES_LLM_API_KEY"]
        if (
            model["provider"] != "custom"
            or not isinstance(model["default"], str)
            or not model["default"].strip()
            or model["key_env"] != "HERMES_LLM_API_KEY"
            or not key
            or url.scheme not in ("http", "https")
            or not url.hostname
            or url.username is not None
            or url.password is not None
            or url.query
            or url.fragment
        ):
            raise ValueError("invalid managed model configuration")
    except (OSError, ValueError, TypeError, KeyError):
        print(
            "Could not read the managed workspace model configuration.", file=sys.stderr
        )
        return 1
    if url.scheme == "http" and not allow_http:
        print(
            "The model endpoint uses HTTP. Pass --allow-http for a private endpoint.",
            file=sys.stderr,
        )
        return 1

    tool = "orgfold_readiness_probe"
    payload = {
        "model": model["default"],
        "messages": [
            {
                "role": "user",
                "content": f"Call {tool} once with value 7. Use the tool.",
            },
        ],
        "tools": [
            {
                "type": "function",
                "function": {
                    "name": tool,
                    "description": "Return the supplied integer for a readiness check.",
                    "parameters": {
                        "type": "object",
                        "properties": {"value": {"type": "integer"}},
                        "required": ["value"],
                        "additionalProperties": False,
                    },
                },
            },
        ],
        "tool_choice": "auto",
        "max_tokens": 256,
        "stream": False,
    }
    request = Request(
        base.rstrip("/") + "/chat/completions",
        data=json.dumps(payload).encode("utf-8"),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    try:
        with build_opener(NoRedirect()).open(request, timeout=45) as response:
            response_body = response.read(64 * 1024 + 1)
        if len(response_body) > 64 * 1024:
            raise ValueError("oversized response")
        result = json.loads(response_body)
        calls = result["choices"][0]["message"]["tool_calls"]
        function = calls[0]["function"]
        args = json.loads(function["arguments"])
        if (
            len(calls) != 1
            or calls[0]["type"] != "function"
            or not isinstance(calls[0]["id"], str)
            or not calls[0]["id"].strip()
            or function["name"] != tool
            or type(args.get("value")) is not int
            or args != {"value": 7}
        ):
            raise ValueError("unexpected tool call")
    except HTTPError as exc:
        print(f"Model endpoint returned HTTP {exc.code}.", file=sys.stderr)
        return 1
    except (OSError, URLError, HTTPException):
        print(
            "Could not reach the model endpoint or the request timed out.",
            file=sys.stderr,
        )
        return 1
    except (ValueError, TypeError, KeyError, IndexError, AttributeError):
        print("The model did not return the expected tool call.", file=sys.stderr)
        return 1
    print("The configured model returned the expected tool call.")
    return 0


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--allow-http", action="store_true")
    sys.exit(main(allow_http=parser.parse_args().allow_http))
