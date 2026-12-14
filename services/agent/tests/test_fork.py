from app.fork import BoardFork, OpError, fingerprint
from tests.conftest import make_board

import pytest


def test_fork_records_ops_without_touching_the_snapshot() -> None:
    snap = make_board()
    fork = BoardFork(snap)
    ref = fork.create_task("c-todo", "New thing", assignee="Sam")
    fork.move_task("t2", "c-done")
    fork.edit_task("t3", title="Fix login timeout bug", assignee="")
    fork.archive_task("t1")

    assert [op["type"] for op in fork.ops] == ["create_task", "move_task", "edit_task", "archive_task"]
    assert fork.ops[2] == {"type": "edit_task", "taskId": "t3", "title": "Fix login timeout bug", "assignee": None}
    assert snap == make_board()  # the base snapshot is untouched
    assert [t["id"] for t in fork.view()["columns"][0]["tasks"]] == [ref]


def test_preview_shows_before_and_after() -> None:
    fork = BoardFork(make_board())
    fork.create_task("c-todo", "New thing")
    fork.move_task("t2", "c-done")
    fork.archive_task("t1")
    preview = {p["taskId"]: p for p in fork.preview()}
    assert preview["new-1"]["kind"] == "created" and preview["new-1"]["before"] is None
    assert preview["t2"]["kind"] == "moved"
    assert preview["t2"]["before"]["column"] == "In progress" and preview["t2"]["after"]["column"] == "Done"
    assert preview["t1"]["kind"] == "archived" and preview["t1"]["after"] is None


def test_base_fingerprints_cover_existing_touched_tasks_only() -> None:
    snap = make_board()
    fork = BoardFork(snap)
    fork.create_task("c-todo", "New")
    fork.edit_task("t2", title="Changed")
    assert fork.base_fingerprints() == {"t2": fingerprint(snap["tasks"][1])}


def test_bad_ids_are_rejected() -> None:
    fork = BoardFork(make_board())
    with pytest.raises(OpError):
        fork.move_task("nope", "c-done")
    with pytest.raises(OpError):
        fork.create_task("no-column", "x")
    fork.archive_task("t1")
    with pytest.raises(OpError):
        fork.edit_task("t1", title="archived already")
