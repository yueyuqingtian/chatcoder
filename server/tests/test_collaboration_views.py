"""离线展示契约。明细为合成字典，既不连接 CLI 也不触发登录或刷新。"""
from types import SimpleNamespace

import pytest

from app.services.collaboration import accounts, quota_view, summary_view


def test_view_exports_are_compatible():
    for name in ("_compute_status", "_format_reset_epoch", "_normalize_agy_quota",
                 "_normalize_codex_quota", "_parse_iso_epoch", "_window_label"):
        assert getattr(accounts, name) is getattr(quota_view, name)
    assert accounts.build_resume_summary is summary_view.build_resume_summary


@pytest.mark.parametrize(("used", "status", "left"), [
    (-5, "ok", 100), (0, "ok", 100), (84, "ok", 16), (85, "low", 15),
    (99, "low", 1), (100, "exhausted", 0), (102, "exhausted", 0),
])
def test_quota_cards_preserve_window_boundaries(used, status, left):
    limits = {"primary": {"usedPercent": used, "windowDurationMins": 300},
              "secondary": {"usedPercent": 0, "windowDurationMins": 10080}}
    data = quota_view._normalize_codex_quota({}, {"rateLimits": limits})
    assert data["status"] == status
    assert data["min_remaining_pct"] == left
    assert [row["window"] for row in data["buckets"]] == ["5h", "weekly"]
    assert [row["remaining_pct"] for row in data["buckets"]] == [left, 100]


def test_group_display_skips_invalid_and_nonfinite_values():
    group = {"name": "demo", "buckets": [
        None, {}, {"remaining_fraction": True}, {"remaining_fraction": float("nan")},
        {"remaining_fraction": float("inf")},
        {"remaining_fraction": 0.11, "window": "5h", "reset_time": "2026-01-01T00:00:00Z"},
    ]}
    data = quota_view._normalize_agy_quota({"command": {"data": {"groups": [None, group]}}})
    assert data["status"] == "low" and data["min_remaining_pct"] == 11
    assert [row["label"] for row in data["buckets"]] == ["demo · 5 小时窗口"]
    assert data["buckets"][0]["reset_epoch"] == 1767225600


def test_small_summary_preserves_original_round_and_order():
    room = SimpleNamespace(contexts={})
    old = [SimpleNamespace(id=n, prompt=f"round-{n}", jobs=[]) for n in (3, 1, 2)]
    current = SimpleNamespace(id=4, prompt="current", jobs=[{
        "state": "done", "text": "finished",
        "file_changes": [{"path": "a.py"}, {"path": "a.py"}, {}, None],
        "files": ["b.py", "a.py", "c.py"],
    }])
    summary = summary_view.build_resume_summary(room, [current, *old], "demo")
    assert not summary["has_original_context"] and summary["round_id"] == 4
    text = summary["summary"]
    assert "round-1" not in text and text.index("round-2") < text.index("round-3")
    assert "- a.py\n- b.py\n- c.py" in text and text.count("a.py") == 1
    assert summary_view.build_resume_summary(room, old, "demo", round_id=55)["round_id"] is None


def test_only_first_24_unique_paths_but_all_job_statuses_survive():
    class Unused:
        def __iter__(self):
            raise AssertionError("不读取未展示的路径列表")

    jobs = [
        {"state": "done", "file_changes": [{"path": "0.md"}], "files": [f"{n}.md" for n in range(26)]},
        {"state": "failed", "error": "synthetic", "file_changes": Unused(), "files": Unused()},
    ]
    current = SimpleNamespace(id=1, prompt="task", jobs=jobs)
    text = summary_view.build_resume_summary(SimpleNamespace(contexts={}), [current], "demo")["summary"]
    assert "synthetic" in text and text.count(".md") == 24 and "- 23.md" in text and "- 24.md" not in text
