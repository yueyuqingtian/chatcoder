"""快照公开列表维持原有字符串契约，内部映射不写回。"""
from copy import deepcopy

import pytest

from app.gateway.schemas import TurnSnapshotOut


@pytest.mark.parametrize("items,expected", [
    ([], []), (None, None), (["a", "a", ""], ["a", "a", ""]),
    ([{"path": "目录/a.txt", "ckpt": "internal"}], ["目录/a.txt"]),
    (["a", {"path": "b", "ckpt": "internal"}, "a"], ["a", "b", "a"]),
    ([None, {"path": None}, {"ckpt": "internal"}, [], 7, {"path": ""}], []),
])
def test_public_snapshot_file_projection(items, expected):
    stored = deepcopy(items)
    snapshot = TurnSnapshotOut.model_validate(
        {"id": 1, "session_id": 1, "turn_id": 2, "file_list": items, "new_files": ["current.txt"]},
        from_attributes=True,
    )
    assert items == stored
    assert snapshot.file_list == expected
    assert snapshot.new_files == ["current.txt"]
    assert "internal" not in snapshot.model_dump_json()


def test_schema_stays_a_list_of_string_or_null():
    public = TurnSnapshotOut.model_json_schema()["properties"]["file_list"]["anyOf"]
    assert {"type": "array", "items": {"type": "string"}} in public
    assert {"type": "null"} in public
