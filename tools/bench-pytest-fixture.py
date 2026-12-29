"""仅在新建临时用户与目录里，比较旧测试夹具和当前版。不得传入数据库。"""
import argparse
import hashlib
from time import perf_counter_ns
import json
import os
import runpy
import shutil
import sqlite3
import subprocess
import sys
import tempfile
from contextlib import closing
from pathlib import Path
from statistics import median

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
ROOT = TOOLS.parent
ROUTERS = "e5af2047486f4801aba2b8f798bbdce48f8b7bb3eac9180d66cf7ed6609e7d95"
PRIOR = "e6f7dd0a2d805ea75cf9005411b5ce21c41f89fa6003c860249a9cb7bf4abf7b"
SCHEMA_FILES = {
    "test_plan_41_229.py": "30185aa97c6bee9bdb621419e778680821a405e96f679d14978bf590d42ce66e",
    "test_plan_doc_turn_written.py": "7f3958e25b05f35c5b8c6a583fd712cdf122f730242a7f0ec6b84b0e94dd3689",
    "test_plan_1085_binary.py": "01aec367a930fc724cca28b3549afa9b72d33b7ecb0f7833004b1dfdec5fffc9",
    "test_compact_target.py": "43d3eed992ed90763aea263f882e7920a3910592048defedc299fed23acc60fa",
    "test_feature_map.py": "5dbdfeb68db836a4d32cfe037d85e84597d8f44e7b74bee8ae0595ac63ef9a15",
    "test_history_read_cards.py": "724a223fae859c7343f7169817cb8cb80abaf88e7da8ae04b87302e123d86153",
    "test_turn_changes_net.py": "6f496c869d8871ee21f2d8c0e31db33b1f674e4d336cd08d25cb88fee244100e",
    "test_checkpoint_gc.py": "a9bc35dc1f9bbee6912721cfda7662a827c10f0b171cd36a0db90288965a9554",
    "test_revert_turn_files.py": "f0a8cba300b5f5d34f2152dbc598eaf29d29bac04bbf04ff42d32617638aae32",
    "test_rollback_attachments.py": "482d324d2f68a163861f201bbd4f1e50e1289dbe69da0c60eab5bfeaaff8c130",
    "test_rollback_binary.py": "ada06e5687554cd1d7ccd265e0431f10f68a0e5418831baeddb2fb6d347b75f1",
    "test_rollback_context_chain.py": "e259408f601b45ca6e0e1bb4af873b1953660cc23c7561942c38e640d41d6bbb",
    "test_turn_diff_scope.py": "5a257fc3b37214a6b1b0ab6970955e93dc50f3679fdebc41a724a3a5ccb03966",
    "test_turn_timestamps.py": "0a4c6d7c5301cc2a99a5b44f0bfe370ab0526ef2cb32c8345c8b28111419bfc1",
    "test_build_artifact_filter.py": "1535d3a0dd0ffd7ded9fdf6a926808468563019a780004ac53a2dbeed07760fa",
    "test_plan_1075_inherit.py": "7d0a5ae35151f818ac72b524faea3768ae43314ba867e470b1a4a0b69d478ef4",
    "test_memory_service_opt.py": "16d77f0c1a7d25e2edd23b14a3f6e4295b4f8c70590c98fdd946daef13e1b8db",
    "test_memory_scope.py": "b2e0bfa4718cfe97966ecdbad925fe5b3190031f7f406a2c8047539b18fce6f0",
    "test_memory_search_rank.py": "33efdcefb4e22107871640ab9e8cd3a9083f0f217e801e06c0619f265c9b30d8",
    "test_memory_consolidate_scope.py": "48b3d727aa7d6208a830c42e82539efafc609e05f0cc7c28802885388c18e602",
    "test_memory_search_paging.py": "7350b4ca6aa0f9a3056f7a687d497babc1ccce6d4c8e9cb4dac4dc1928b1eba7",
    "test_file_reviews.py": "a79e75e235b8aa9aadc1c22e211418ea6a63c70b7cf48c0f20df54fde8ba12bb",
    "test_turn_changes_path_dedupe.py": "f028660931ff4eb906153cd467806f40ecfe85bf99db90ad52aab315b7eef132",
    "test_round_turn_changes.py": "baca436bcc971607211be309ea83fa0489d87b18250e0bd2d6c87bfb53fb0809",
    "test_compression_service.py": "e302363b1791b276e4c87d2527f900b6d96b0b8331f33455418561fcd420cb22",
    "test_goal_mode.py": "c4d4268fca5619eedcbb2789dd36ea035445f6766f7fa925628446fd19b50db9",
    "test_usage_stats.py": "0f8690a375ccf653d4ebf0126058f0b04be994e0d474c4722022d666dea30455",
    "test_usage_records.py": "0ab896fd5008baf202711544830ce5458155b97687dbba4253c00f326f2ee8d1",
    "test_database_concurrency.py": "2271594f6847def0b80a9fbcfc614a14648dd06ecdf71797903c99ff1bebfc60",
}
SUITES = {
    "extension-cards": ("extension_card_reads", "collaboration_catalog_read", "collaboration_candidates_read"),
    "snapshots": ("snapshot_views", "rollback_view_reads", "message_history", "checkpoint_gc"),
    "panels": ("plan_41_229", "plan_doc_turn_written", "plan_1085_binary", "compact_target",
               "feature_map", "history_read_cards"),
    "memory": ("memory_panel_read", "memory_service_opt", "memory_scope", "memory_search_rank",
               "memory_consolidate_scope", "memory_search_paging"),
    "catalog": ("collaboration_catalog_read", "collaboration_candidates_read"),
    "candidates": ("collaboration_candidates_read",),
    "restore": ("turn_changes_net", "checkpoint_gc", "revert_turn_files", "rollback_attachments",
                "rollback_binary", "rollback_context_chain", "turn_diff_scope", "turn_timestamps",
                "build_artifact_filter", "plan_1075_inherit"),
    "profiles": ("subagent_tools", "profile_card_projection"),
    "lock": ("revert_turn_files", "turn_changes_net", "revert_summary"),
    "preview": ("rollback_view_reads", "rollback_context_chain"),
    "read-models": ("workflow_short_reads", "workflow_progress_reads", "workflow_node_briefs",
                    "subagent_panel_projection", "session_card_projection", "product_path_projection",
                    "rollback_view_reads"),
    "workflow-lane": ("workflow_short_reads", "workflow_progress_reads", "workflow_drift_report"),
    "workflow-panel": ("workflow_progress_reads", "workflow_node_briefs", "plan_20261013_wf_order"),
    "briefs": ("subagent_panel_projection", "plan_20261013_wf_order", "workflow_node_briefs"),
    "extensions": ("memory_service_opt", "memory_scope", "memory_search_rank",
                   "memory_consolidate_scope", "memory_search_paging", "file_reviews",
                   "turn_changes_path_dedupe", "round_turn_changes", "compression_service", "goal_mode"),
    "usage": ("usage_history_batch", "usage_stats", "usage_rollup", "usage_records"),
    "schema": ("database_concurrency", "usage_stats", "usage_records"),
    "storage": ("session_cards", "history_read_cards", "message_window", "message_history"),
    "integrity": ("database_concurrency", "write_engine", "write_queue", "write_behind",
                  "session_card_indexes", "db_reset"),
}
HOOK = r"""
import time
import json


COLLECTING = time.perf_counter_ns()


def pytest_collection_finish(session):
    elapsed = (time.perf_counter_ns() - COLLECTING) / 1e6
    Path("collection.txt").write_text(str(round(elapsed, 3)), encoding="ascii")


@pytest.hookimpl(hookwrapper=True)
def pytest_fixture_setup(fixturedef, request):
    if fixturedef.argname != "_reset_shared_test_db":
        yield
        return
    from app.persistence.database import engine
    from sqlalchemy import event

    target = (request.getfixturevalue("_fixture_engine") if "_fixture_engine" in fixturedef.argnames
              else engine.sync_engine)
    count = 0
    def observe(*_):
        nonlocal count
        count += 1
    event.listen(target, "before_cursor_execute", observe)
    started = time.perf_counter_ns()
    try:
        yield
    finally:
        elapsed = (time.perf_counter_ns() - started) / 1e6
        event.remove(target, "before_cursor_execute", observe)
        with Path("fixture-times.jsonl").open("a", encoding="ascii") as out:
            out.write(json.dumps([elapsed, count, request.node.path.name]) + "\n")


def pytest_runtest_logreport(report):
    if report.when == "setup" and report.passed:
        with Path("setup-times.jsonl").open("a", encoding="ascii") as out:
            out.write(json.dumps([report.nodeid, report.duration * 1000]) + "\n")
    if report.when == "call" and report.passed:
        with Path("test-times.jsonl").open("a", encoding="ascii") as out:
            out.write(json.dumps([report.nodeid, report.duration * 1000]) + "\n")

"""


def _groups(work, fixtures, total):
    calls = [json.loads(line) for line in (work / "test-times.jsonl").read_text().splitlines()]
    groups = {}
    for elapsed, count, name in fixtures:
        group = groups.setdefault(name, {"fixed_ms": 0, "sql": 0, "calls_ms": 0, "passed": 0})
        group["fixed_ms"] += round(elapsed, 4)
        group["sql"] += count
    setup = [json.loads(line) for line in (work / "setup-times.jsonl").read_text().splitlines()]
    assert [row[0] for row in setup] == [row[0] for row in calls]
    for node, ms in setup:
        group = groups[Path(node.split("::")[0]).name]
        group["setup_ms"] = round(group.get("setup_ms", 0) + ms, 3)
    for node, ms in calls:
        name = Path(node.split("::")[0]).name
        groups[name]["calls_ms"] += round(ms, 4)
        groups[name]["passed"] += 1
    assert len(calls) == len(fixtures) and calls
    for group in groups.values():
        assert group["passed"] > 0
        for key in ("fixed_ms", "calls_ms"):
            group[key] = round(group[key], 3)
    return {"groups": groups, "time_ms": total, "passed": len(calls),
            "collection_ms": float((work / "collection.txt").read_text(encoding="ascii")),
            "tests_sha256": hashlib.sha256(json.dumps([row[0] for row in calls]).encode()).hexdigest()}


STAGES = r"""
# 仅附加于隔离副本：拆分本轮夹具的开销，子函数耗时包含在父函数里。
from collections import defaultdict
from statistics import median


_DURATIONS = defaultdict(list)


def _observe_stage(name):
    original = globals()[name]

    def measured(*args, **kwargs):
        start = time.perf_counter_ns()
        try:
            return original(*args, **kwargs)
        finally:
            _DURATIONS[name].append((time.perf_counter_ns() - start) / 1e6)

    globals()[name] = measured


for _stage in ("_check_fixture_path", "_catalog", "_ensure_test_schema", "_occupied", "_clear_test_rows"):
    if _stage in globals():
        _observe_stage(_stage)


def pytest_sessionfinish(session):
    data = {}
    for name, values in _DURATIONS.items():
        data[name] = {"count": len(values), "sum": round(sum(values), 3),
                      "p50": round(median(values), 3), "p95": round(sorted(values)[(95*len(values)-1)//100], 3)}
    Path("fixture-stages.json").write_text(json.dumps(data), encoding="utf8")
"""


IMPORT_PROBE = r"""
from collections import Counter

_module_times = {}
_collecting_modules = {}


def pytest_collectstart(collector):
    if isinstance(collector, pytest.Module):
        _collecting_modules[collector.nodeid] = (time.perf_counter_ns(), set(sys.modules))


def pytest_collectreport(report):
    started = _collecting_modules.pop(report.nodeid, None)
    if started:
        stamp, prior = started
        added = set(sys.modules).difference(prior)
        _module_times[report.nodeid] = {
            "ms": round((time.perf_counter_ns() - stamp) / 1e6, 3),
            "modules": len(added),
            "app": sum(name.startswith("app.") for name in added),
            "groups": Counter(name.split(".")[0] for name in added).most_common(10),
        }
        Path("collect-modules.json").write_text(json.dumps(_module_times), encoding="ascii")
"""


def _import_stats(stderr):
    # 只保留模块名和 importtime 数字；不落外部环境、路径或测试 stderr。
    rows = []
    for line in stderr.decode("utf8", errors="replace").splitlines():
        if not line.startswith("import time:"):
            continue
        fields = [v.strip() for v in line[12:].split("|")]
        if len(fields) == 3 and all(v.isdecimal() for v in fields[:2]):
            own, total, module = fields
            if all(x.isidentifier() for x in module.split(".")):
                rows.append((module, int(own), int(total)))
    return {"own_us": sorted(rows, key=lambda r: -r[1])[:20],
            "app_us": sorted((r for r in rows if r[0].startswith("app.")), key=lambda r: -r[2])[:18]}


def trial(version, iterations, baseline=None, suite=None, schema_baseline=None, *,
          fixture_baseline=None, stages=False, profile_imports=False):
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-pytest-") as folder:
        root = Path(folder).resolve()
        assert root.name.startswith("chatcoder-synthetic-pytest-")
        COMMON["source"](root, False)
        for name in ("profile", "roaming", "local", "workspace", "uploads"):
            (root / name).mkdir()
        env = COMMON["isolated_env"](root)
        env.update(PYTEST_DISABLE_PLUGIN_AUTOLOAD="1", GIT_TERMINAL_PROMPT="0",
                   CHATCODER_TEST_ROUNDS=str(iterations), GIT_ALLOW_PROTOCOL="",
                   GIT_NO_LAZY_FETCH="1", NO_PROXY="127.0.0.1,localhost",
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
        work = root / "server"
        assert not (work / ".env").exists()
        tests = work / "tests"
        tests.mkdir()
        (tests / "__init__.py").touch()
        shutil.copyfile(ROOT / "server/pyproject.toml", work / "pyproject.toml")
        shutil.copyfile(TOOLS / "backend-qa/fixture_case.py", tests / "test_rounds.py")
        cases = ["tests/test_rounds.py"]
        if suite:
            cases = [f"tests/test_{name}.py" for name in SUITES[suite]]
            shutil.copyfile(ROOT / "server/tests/empty_schema.py", tests / "empty_schema.py")
            if suite in ("briefs", "workflow-panel", "workflow-lane", "read-models"):
                dep = "tests/test_workflow_runtime.py"
                shutil.copyfile(ROOT / "server" / dep, work / dep)
            for name in cases:
                if schema_baseline and version == "A":
                    raw = (schema_baseline / "server" / name).read_bytes()
                    if hashlib.sha256(raw.replace(b"\r\n", b"\n")).hexdigest() != SCHEMA_FILES[Path(name).name]:
                        raise ValueError("原始测试文件不匹配")
                    (work / name).write_bytes(raw)
                else:
                    shutil.copyfile(ROOT / "server" / name, work / name)
        if version == "A" and fixture_baseline:
            src = (fixture_baseline / "server/tests/conftest.py").read_text(encoding="utf8")
            if hashlib.sha256(src.encode()).hexdigest() != "a4d4a99dcdccd802e6806390504c650dbf06735f97329161b71e8e3bc328a857":
                raise ValueError("本轮夹具基线 SHA-256 不匹配")
        elif version == "A" and baseline:
            raw = (baseline / "server/tests/conftest.py").read_bytes()
            if hashlib.sha256(raw.replace(b"\r\n", b"\n")).hexdigest() != PRIOR:
                raise ValueError("120 号夹具基准 SHA-256 不匹配")
            src = raw.decode("utf8")
            init = "app/gateway/routers/__init__.py"
            prior = (baseline / "server" / init).read_bytes()
            if hashlib.sha256(prior.replace(b"\r\n", b"\n")).hexdigest() != ROUTERS:
                raise ValueError("120 号路由入口 SHA-256 不匹配")
            (work / init).write_bytes(prior)
        elif version == "A" and not schema_baseline:
            src = subprocess.run(["git", "--no-pager", "--no-optional-locks", "show",
                                  COMMON["BASE"] + ":server/tests/conftest.py"],
                                 cwd=ROOT, env=env, check=True, stdin=subprocess.DEVNULL,
                                 capture_output=True, timeout=30,
                                 creationflags=subprocess.CREATE_NO_WINDOW).stdout.decode("utf8")
        else:
            src = (ROOT / "server/tests/conftest.py").read_text(encoding="utf8")
        hooks = HOOK + (STAGES if stages else "") + (IMPORT_PROBE if profile_imports else "")
        (tests / "conftest.py").write_text(src + "\n" + hooks, encoding="utf8")
        timers = ["-X", "importtime"] if profile_imports else []
        capture = ["--capture=sys"] if profile_imports else []
        start = perf_counter_ns()
        result = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", *timers, "-m", "pytest", *capture,
                                 "-p", "pytest_asyncio.plugin", "-p", "no:cacheprovider",
                                 "-q", "--disable-warnings", "--tb=short", *cases],
                                cwd=work, env=env, check=False, stdin=subprocess.DEVNULL,
                                capture_output=True, timeout=240,
                                creationflags=subprocess.CREATE_NO_WINDOW)
        total = round((perf_counter_ns() - start) / 1e6, 3)
        if result.returncode:
            stderr = b"\n".join(s for s in result.stderr.splitlines() if not s.startswith(b"import time:"))
            excerpt = (result.stdout + stderr).decode("utf8", errors="replace")
            print(excerpt[-2000:].replace(str(root), "<tmp>"))
            raise AssertionError("临时夹具行为校验未通过")
        with closing(sqlite3.connect((root / "chatcoder_pytest.db").as_uri() + "?mode=ro",
                                     uri=True)) as db:
            assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
            assert not db.execute("PRAGMA foreign_key_check").fetchall()
        rows = [json.loads(line) for line in (work / "fixture-times.jsonl").read_text().splitlines()]
        extra = {}
        if profile_imports:
            extra["collection"] = json.loads((work / "collect-modules.json").read_text(encoding="ascii"))
            extra["imports"] = _import_stats(result.stderr)
        if stages:
            extra["stages"] = json.loads((work / "fixture-stages.json").read_text(encoding="utf8"))
        if suite:
            return {"version": version, **_groups(work, rows, total), **extra}
        assert len(rows) == iterations + 3, len(rows)
        assert all(count >= 1 for _, count, _ in rows)
        warm = rows[1:-2]
        elapsed = sorted(row[0] for row in warm)
        sql = [row[1] for row in warm]
        return {"version": version, **extra, "hot": len(warm), "cold_ms": round(rows[0][0], 3),
                "p50_ms": round(median(elapsed), 3),
                "p95_ms": round(elapsed[(95 * len(warm) - 1) // 100], 3),
                "sql_min": min(sql), "sql_max": max(sql), "repair_ms": round(rows[-1][0], 3)}


def main():
    if os.name != "nt" or not __debug__:
        raise SystemExit("需要 Windows 和启用断言的 Python")
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=20, choices=range(2, 101))
    source = parser.add_mutually_exclusive_group()
    source.add_argument("--fixture-baseline", type=Path, help="仅更换本轮 conftest.py，复验热重置开销")
    parser.add_argument("--stages", action="store_true", help="在临时副本测量夹具阶段（父子时间重叠）")
    source.add_argument("--baseline", type=Path, help="前一版 120 号夹具根目录，默认使用 e24114a6")
    source.add_argument("--schema-baseline", type=Path, help="仅换用对应的原始测试，对比建表策略")
    parser.add_argument("--suite", choices=SUITES, help="用真实离线测试文件替换合成轮次")
    parser.add_argument("--quick", action="store_true", help="使用 AB，不代替正式 ABBA")
    parser.add_argument("--current", action="store_true", help="只复验当前工作区")
    parser.add_argument("--profile-imports", action="store_true", help="仅诊断：收集分模块及导入耗时，不用于 ABBA")
    args = parser.parse_args()
    if args.profile_imports and (not args.current or not args.suite):
        parser.error("--profile-imports 需指定 --current 与 --suite")
    if args.schema_baseline and args.suite not in ("schema", "extensions", "restore", "panels"):
        parser.error("--schema-baseline 仅配合 --suite schema、extensions、restore 或 panels")
    data = []
    for side in ("B" if args.current else "AB" if args.quick else "ABBA"):
        result = trial(side, args.rounds, args.baseline, args.suite, args.schema_baseline,
                       fixture_baseline=args.fixture_baseline, stages=args.stages, profile_imports=args.profile_imports)
        if args.suite and data:
            assert result["tests_sha256"] == data[0]["tests_sha256"]
        print(result, flush=True)
        data.append(result)
    print("FIXTURE_JSON=" + json.dumps(data, separators=(",", ":")))


if __name__ == "__main__":
    main()
