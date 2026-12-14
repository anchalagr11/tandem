"""The Claude loop, driven by a fake client: no network, no API key."""

from __future__ import annotations

from types import SimpleNamespace as NS
from typing import Any

import pytest

from app.fork import BoardFork
from app.planners import ClaudePlanner, PlannerError
from tests.conftest import make_board


def tool_use(id: str, name: str, input: dict[str, Any]) -> NS:
    return NS(type="tool_use", id=id, name=name, input=input)


def text(t: str) -> NS:
    return NS(type="text", text=t)


class FakeClient:
    def __init__(self, responses: list[NS]):
        self.responses = list(responses)
        self.requests: list[dict[str, Any]] = []
        self.beta = NS(messages=NS(create=self.create))

    def create(self, **kwargs: Any) -> NS:
        self.requests.append({**kwargs, "messages": list(kwargs["messages"])})  # snapshot: the loop keeps appending
        return self.responses.pop(0)


def planner(responses: list[NS], **kw: Any) -> tuple[ClaudePlanner, FakeClient]:
    client = FakeClient(responses)
    return ClaudePlanner(client=client, **kw), client


def test_runs_tools_on_the_fork_and_returns_the_summary() -> None:
    p, client = planner(
        [
            NS(stop_reason="tool_use", content=[tool_use("u1", "view_board", {})]),
            NS(
                stop_reason="tool_use",
                content=[
                    tool_use("u2", "move_task", {"task_id": "t2", "column_id": "c-done"}),
                    tool_use("u3", "edit_task", {"task_id": "missing", "title": "x"}),
                ],
            ),
            NS(stop_reason="end_turn", content=[text("Moved the settings redesign to Done.")]),
        ]
    )
    fork = BoardFork(make_board())
    result = p.plan(fork, "move the settings work to done")

    assert result.summary == "Moved the settings redesign to Done."
    assert fork.ops == [{"type": "move_task", "taskId": "t2", "columnId": "c-done"}]

    req = client.requests[0]
    assert req["model"] == "claude-opus-5-5"
    assert req["fallbacks"] == "default" and "server-side-fallback-2026-07-01" in req["betas"]
    # Both results of the parallel calls come back in one user message, the bad one as an error.
    results = client.requests[2]["messages"][-1]["content"]
    assert [r["tool_use_id"] for r in results] == ["u2", "u3"]
    assert [r["is_error"] for r in results] == [False, True]


def test_step_limit_is_enforced_in_code() -> None:
    looping = [NS(stop_reason="tool_use", content=[tool_use(f"u{i}", "view_board", {})]) for i in range(5)]
    p, _ = planner(looping, max_steps=3)
    with pytest.raises(PlannerError, match="3 steps"):
        p.plan(BoardFork(make_board()), "loop forever")


def test_op_limit_is_enforced_in_code() -> None:
    creates = [tool_use(f"u{i}", "create_task", {"column_id": "c-todo", "title": f"t{i}"}) for i in range(4)]
    p, client = planner(
        [NS(stop_reason="tool_use", content=creates), NS(stop_reason="end_turn", content=[text("ok")])], max_ops=2
    )
    fork = BoardFork(make_board())
    p.plan(fork, "make lots")
    assert len(fork.ops) == 2
    assert [r["is_error"] for r in client.requests[1]["messages"][-1]["content"]] == [False, False, True, True]


def test_refusal_stops_the_run() -> None:
    p, _ = planner([NS(stop_reason="refusal", content=[])])
    with pytest.raises(PlannerError, match="declined"):
        p.plan(BoardFork(make_board()), "anything")


def test_token_budget_is_enforced_in_code() -> None:
    big = NS(input_tokens=150_000, output_tokens=60_000)
    p, _ = planner([NS(stop_reason="tool_use", content=[tool_use("u1", "view_board", {})], usage=big)],
                   max_tokens_per_run=200_000)
    with pytest.raises(PlannerError, match="budget of 200,000 tokens"):
        p.plan(BoardFork(make_board()), "anything")


def test_guard_can_stop_the_run_between_steps() -> None:
    from app.planners import PlannerStopped

    calls = {"n": 0}

    def guard():
        calls["n"] += 1
        if calls["n"] == 2:
            raise PlannerStopped("switched off")

    looping = [NS(stop_reason="tool_use", content=[tool_use(f"u{i}", "view_board", {})]) for i in range(5)]
    p, client = planner(looping)
    with pytest.raises(PlannerStopped):
        p.plan(BoardFork(make_board()), "loop", guard=guard)
    assert len(client.requests) == 1
