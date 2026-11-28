import json
import uuid
from collections.abc import Sequence

import httpx2
import pytest

from worker.tracker import Linear, TrackerError, find_open


async def test_linear_tracker_is_team_scoped_and_keeps_comments_on_read() -> None:
    team = str(uuid.uuid4())
    token = uuid.uuid4().hex
    title = "Upload fails"
    issue = {
        "id": "issue-1",
        "url": "https://linear.app/example/issue/APP-7",
        "title": title,
        "description": "Original report",
        "team": {"id": team},
        "state": {"type": "started"},
    }
    writes: list[dict[str, object]] = []

    def page(key: str, nodes: Sequence[object], cursor: str | None = None) -> httpx2.Response:
        return httpx2.Response(
            200,
            json={
                "data": {
                    key: {
                        "nodes": nodes,
                        "pageInfo": {"endCursor": cursor, "hasNextPage": cursor is not None},
                    }
                }
            },
        )

    def graphql(request: httpx2.Request) -> httpx2.Response:
        assert str(request.url) == "https://api.linear.app/graphql"
        assert request.headers["authorization"] == token
        payload = json.loads(request.content)
        query, variables = payload["query"], payload["variables"]
        if "TrackerIdentity" in query:
            assert variables == {"id": team}
            return httpx2.Response(
                200,
                json={
                    "data": {
                        "team": {"id": team, "key": "APP"},
                        "viewer": {"id": "bot"},
                    }
                },
            )
        if "TrackerIssues" in query:
            filters = variables["filters"]
            assert filters["team"] == {"id": {"eq": team}}
            if "id" in filters:
                items = [issue] if filters["id"]["eq"] in ("issue-1", "APP-7") else []
                return page("issues", items)
            assert filters["title"] == {"containsIgnoreCase": issue["title"]}
            return page(
                "issues",
                [
                    {**issue, "id": "wrong-team", "team": {"id": "other"}},
                    {**issue, "id": "finished", "state": {"type": "canceled"}},
                    issue,
                ],
            )
        if "TrackerLabels" in query:
            assert variables["filters"]["name"]["in"] == ["from-users", "support", "bug"]
            parent = {"id": "group", "groupType": "singleSelect"}
            return page(
                "issueLabels",
                [
                    {"id": "group", "isGroup": True, "name": "support"},
                    {"id": "label-2", "isGroup": False, "name": "bug", "parent": parent},
                    {"id": "label-1", "isGroup": False, "name": "from-users", "parent": parent},
                ],
            )
        if "TrackerComments" in query:
            assert variables["filters"]["issue"]["team"] == {"id": {"eq": team}}
            if variables["after"] is None:
                return page("comments", [{"body": "First"}], cursor="next")
            assert variables["after"] == "next"
            return page("comments", [{"body": "Second"}])
        writes.append(variables["input"])
        if "TrackerCreate" in query:
            return httpx2.Response(
                200,
                json={
                    "data": {
                        "issueCreate": {"success": True, "issue": issue},
                    }
                },
            )
        assert "TrackerComment" in query
        return httpx2.Response(200, json={"data": {"commentCreate": {"success": True}}})

    async with httpx2.AsyncClient(transport=httpx2.MockTransport(graphql)) as http:
        tracker = Linear(team, token, http)
        found = await find_open(tracker, title)
        assert found is not None and found.ref == "issue-1"
        assert await tracker.is_own("bot")
        assert not await tracker.is_own("employee")
        assert await tracker.closed_by("APP-9 is related. Fixes APP-7. Closes OTHER-7.") == [
            "issue-1"
        ]
        assert await tracker.read("outside") is None
        with pytest.raises(TrackerError, match="outside"):
            await tracker.comment("outside", "No")
        status = await tracker.read("APP-7")
        assert status is not None and status.texts == ["Original report", "First", "Second"]
        await tracker.create("support-bug", "New item", "Details")
        await tracker.comment(found.ref, "Comment")
    assert writes == [
        {"teamId": team, "title": "New item", "description": "Details", "labelIds": ["label-1"]},
        {"issueId": "issue-1", "body": "Comment"},
    ]


async def test_linear_graphql_errors_do_not_leak_response_details() -> None:
    transport = httpx2.MockTransport(
        lambda _: httpx2.Response(200, json={"errors": [{"message": "private search text"}]})
    )
    async with httpx2.AsyncClient(transport=transport) as http:
        tracker = Linear("test-team", uuid.uuid4().hex, http)
        with pytest.raises(TrackerError, match=r"^Linear API: GraphQL request failed$"):
            await tracker.identity()
