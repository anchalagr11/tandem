import json

import pytest

from app.rules import DEFAULT_POLICY_PATH, Policy, check_proposal

SHARED = json.loads((DEFAULT_POLICY_PATH.parent / "cases.json").read_text())
POLICY = Policy.load(DEFAULT_POLICY_PATH)


@pytest.mark.parametrize("case", SHARED["cases"], ids=[c["name"] for c in SHARED["cases"]])
def test_shared_cases(case) -> None:
    rules = sorted({v["rule"] for v in check_proposal(case.get("board", SHARED["board"]), case["ops"], POLICY, SHARED["requestedBy"])})
    assert rules == sorted(case["violations"])
