"""Offline Rust schema-upgrade contract. No database, SQL or network input from the caller.

All data files and every SQLite destination are freshly generated in a single-use temp tree.
No import of the Python application or its settings. Run -I -B for Python isolation.
"""
import argparse
import ast
from contextlib import closing
from dataclasses import dataclass
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile

ROOT = Path(__file__).resolve().parents[1]
SQL = ROOT / "server-rs/sql"
TABLES = (SQL / "tables.sql").read_text(encoding="utf8")
INDEXES = (SQL / "indexes.sql").read_text(encoding="utf8")
CANDIDATES = {
    "sessions": "message_revision fork_info fork_snapshot fork_request_id goal_text goal_status "
                "goal_turns_used goal_created_at side_kind reasoning_effort pinned_at",
    "projects": "is_worktree parent_project_id worktree_branch icon color",
    "messages": "turn_id deleted",
    "turns": "inherited plan_doc_path plan_status",
    "workflow_runs": "closed_reason",
    "workflow_nodes": "conflict_json",
    "workflow_tool_calls": "effect_json",
    "desktop_recipes": "scope",
}
SAFE = frozenset(f"{t}.{col}" for t, names in CANDIDATES.items() for col in names.split())
# plan-20261216-native-qa：保留 K 批的 25 列原样，另验 K2 白名单与组合。
ORIGINAL = SAFE
K2 = {
    "sessions": "side_parent_id workspace_root knowledge_base_ids rules_doc rules_docs pinned fork_parent_id worktree_path last_usage_at shared_context title_source",
    "artifacts": "git_baseline files",
    "tasks": "turn_id agent_id subsession_id note kind depends_on estimate is_hidden needs_review",
    "audit_logs": "turn_id",
    "rollback_writes": "call_key op before_hash after_hash workflow_run_id attempt_id",
    "agents": "checkpoint_json workflow_node_id subagent_mode subagent_role subagent_profile_id subagent_profile_name",
    "usage_records": "gen_ms",
    "scheduled_tasks": "last_status last_error",
    "memory_entries": "project_id expires_at superseded_by keywords",
    "collaboration_rooms": "pinned roles_config",
    "collaboration_rounds": "resources plan",
    "subagent_profiles": "reasoning_effort display_name revision"
}
EXTENDED = frozenset(f"{t}.{col}" for t, names in K2.items() for col in names.split())
SAFE |= EXTENDED
MISSING = frozenset(["browser_bookmarks", "browser_history"])
FIXTURE_INDEX = "ix_browser_bookmarks_url"
DATA = ("projects", "sessions", "messages", "turns", "memory_entries", "fixture_notes",
        "desktop_recipes", "workflow_runs", "workflow_nodes", "workflow_attempts", "workflow_tool_calls",
        "tasks", "agents", "artifacts", "audit_logs", "usage_records", "scheduled_tasks",
        "collaboration_rooms", "collaboration_rounds", "rollback_writes", "subagent_profiles")
WAL_TITLE = "只在 WAL 中提交 / test"
NO_CHANGE = "current"
UPGRADE = "upgradeable"
REFUSE = "unsupported"


@dataclass(frozen=True)
class Case:
    name: str
    expected: str
    omitted: frozenset = frozenset()
    tables: frozenset = frozenset()
    wal: bool = False


def cases():
    yield Case("current", NO_CHANGE)
    yield Case("missing-index", UPGRADE)
    yield Case("wrong-index", REFUSE)
    yield Case("view", REFUSE)
    yield Case("trigger", REFUSE)
    yield Case("virtual", REFUSE)
    yield Case("single", UPGRADE, frozenset({"sessions.message_revision"}))
    yield Case("columns", UPGRADE, ORIGINAL)
    yield Case("expanded", UPGRADE, EXTENDED)
    yield Case("expanded-partial", UPGRADE, frozenset({"tasks.note", "agents.subagent_role",
                                                      "collaboration_rounds.plan", "sessions.shared_context"}))
    yield Case("tables", UPGRADE, tables=MISSING)
    yield Case("combined-wal", UPGRADE, ORIGINAL, MISSING, True)
    yield Case("expanded-wal", UPGRADE, SAFE, MISSING, True)
    yield Case("unknown-required", REFUSE)
    yield Case("memory-nullability", REFUSE)
    yield Case("memory-interrupted", REFUSE)
    yield Case("auth-layout", REFUSE, frozenset({"ta3_auth.auth_version"}))
    yield Case("core-missing", REFUSE, frozenset({"messages.thread_id"}))
    yield Case("malformed", REFUSE)


def schema(c):
    tables = [r[0] for r in c.execute("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%'")]
    return {f"{t}.{r[1]}": tuple(r[2:6]) for t in tables for r in c.execute(f'PRAGMA table_info("{t}")')}


def inventory():
    text = (ROOT / "server/app/persistence/migrations.py").read_text(encoding="utf8")
    tree = ast.parse(text)
    items = next(ast.literal_eval(n.value) for n in tree.body
                 if isinstance(n, ast.AnnAssign) and getattr(n.target, "id", None) == "_MIGRATIONS")
    legacy = {f"{t}.{name}": ddl for t, name, ddl in items}
    with closing(sqlite3.connect(":memory:")) as c:
        c.executescript(TABLES)
        c.executescript(INDEXES)
        current = schema(c)
        idx = {r[0] for r in c.execute("SELECT name FROM sqlite_schema WHERE type='index' AND sql IS NOT NULL")}
    assert len(ORIGINAL) == 25 and len(EXTENDED) == 49 and not (ORIGINAL & EXTENDED)
    assert SAFE <= legacy.keys() & current.keys()
    for key in EXTENDED:
        assert legacy[key].split()[0] == current[key][0]
        assert ("NOT NULL" in legacy[key]) == bool(current[key][1])
        assert not current[key][1] or "DEFAULT" in legacy[key]
    mapping = ROOT / "docs/refactor-handoffs/backend-support/12-schema-fields.json"
    assert json.loads(mapping.read_text(encoding="utf8")) == {key: legacy[key] for key in ORIGINAL}
    return current, idx, legacy, {
        "tables": len({k.split(".")[0] for k in current}), "columns": len(current), "indexes": len(idx),
        "migration_specs": len(items), "unmatched_specs": sorted(set(legacy) - set(current)),
        "nullable_diff": sorted(k for k in legacy.keys() & current.keys()
                                 if ("NOT NULL" in legacy[k]) != bool(current[k][1])),
        "safe_candidates": sorted(SAFE), "empty_tables": sorted(MISSING),
    }


def assert_root(folder):
    assert folder.is_absolute() and folder.name.startswith("chatcoder-synthetic-schema-")
    assert folder.resolve() == folder and folder.is_dir() and not folder.is_symlink()


def statements(script):
    block = ""
    for line in script.splitlines():
        if line.strip().startswith("--"):
            continue
        block += line + "\n"
        if sqlite3.complete_statement(block):
            yield block.strip()
            block = ""
    assert not block.strip()


def build(c, case):
    if case.name == "malformed":
        c.execute("CREATE TABLE unrelated (id INTEGER PRIMARY KEY, note TEXT)")
        c.execute("INSERT INTO unrelated VALUES(1,'source remains intact')")
        c.commit()
        return
    for ddl in statements(TABLES):
        table = re.match(r"CREATE TABLE (\w+) ", ddl).group(1)
        if table in case.tables:
            continue
        for key in sorted(case.omitted):
            tab, column = key.split(".")
            if tab == table:
                # Selected historical columns have no compound types or constraints.
                ddl, n = re.subn(r', "?' + re.escape(column) + r'"? [^,]+(?=, )', "", ddl)
                assert n == 1, key
        if table == "memory_entries" and case.name == "memory-nullability":
            ddl = ddl.replace("session_id BIGINT,", "session_id BIGINT NOT NULL,")
            ddl = ddl.replace("origin VARCHAR(16) DEFAULT 'manual' NOT NULL", "origin VARCHAR(16)")
        c.execute(ddl)
    for ddl in statements(INDEXES):
        if FIXTURE_INDEX in ddl and case.name in {"missing-index", "wrong-index"}:
            if case.name == "wrong-index":
                c.execute(f"CREATE INDEX {FIXTURE_INDEX} ON browser_bookmarks(title)")
            continue
        try:
            c.execute(ddl)
        except sqlite3.OperationalError as exc:
            reason = str(exc).split(": ")[-1].split(".")[-1]
            missing = reason in case.tables or any(k.endswith("." + reason) for k in case.omitted)
            if not missing or not str(exc).startswith(("no such column:", "no such table:")):
                raise
    c.execute("ALTER TABLE sessions ADD COLUMN demo_note TEXT")
    if case.name == "unknown-required":
        c.execute("ALTER TABLE sessions ADD COLUMN plan_restore_after_turn BOOLEAN NOT NULL")
    if case.name == "memory-interrupted":
        c.execute("CREATE TABLE memory_entries__nullable_tmp AS SELECT * FROM memory_entries WHERE 0")
    c.execute("CREATE TABLE fixture_notes(id INTEGER PRIMARY KEY,note TEXT)")
    c.execute("CREATE INDEX fixture_title ON sessions(title)")
    c.execute("CREATE INDEX fixture_note ON fixture_notes(note)")
    if case.name == "trigger":
        c.execute("CREATE TRIGGER fixture_event AFTER UPDATE ON fixture_notes BEGIN SELECT 1; END")
    if case.name == "view":
        c.execute("CREATE VIEW fixture_rows AS SELECT id FROM fixture_notes")
    if case.name == "virtual":
        # No load_extension or third-party modules. A built-in empty index only.
        if c.execute("SELECT sqlite_compileoption_used('ENABLE_FTS5')").fetchone()[0]:
            c.execute("CREATE VIRTUAL TABLE fixture_virtual USING fts5(body)")
        elif c.execute("SELECT sqlite_compileoption_used('ENABLE_RTREE')").fetchone()[0]:
            c.execute("CREATE VIRTUAL TABLE fixture_virtual USING rtree(id, x0, x1)")
        else:
            raise RuntimeError("SQLite build must provide FTS5 or RTREE for the empty virtual table case")
    c.commit()
    if case.wal:
        c.execute("PRAGMA wal_checkpoint(TRUNCATE)")
    cols = schema(c)

    def add(table, **fields):
        values = {k: v for k, v in fields.items() if f"{table}.{k}" in cols}
        names = ",".join('"' + k + '"' for k in values)
        c.execute(f"INSERT INTO {table} ({names}) VALUES({','.join('?' for _ in values)})", list(values.values()))

    add("projects", id=1, name="sample", path="synthetic/no-io", auto_scan_rules=0, pinned=0,
        archived=0, is_worktree=0)
    for n, mode in enumerate(("default", "accept_edits", "plan", "readonly"), 1):
        title = WAL_TITLE if n == 1 and case.wal else f"中文 {n}"
        add("sessions", id=n, project_id=1, title=title, status="idle", pinned=0,
            side_parent_id=None if n == 1 else 1, permission_mode=mode, approval_mode="ask",
            plan_restore_after_turn=0, last_prompt_tokens=7, goal_status="none", goal_turns_used=2,
            demo_note=f"preserve {n}")
    add("turns", id=10, session_id=1, status="done", token_usage=3)
    add("messages", id=21, session_id=1, turn_id=10, thread_id=None, sender_type="user", msg_type="text",
        content='{"text":"例子\\nexample"}', token_usage=3, deleted=0)
    add("memory_entries", id=31, session_id=1, text="synthetic", kind="fact", usage_count=1, scope="session",
        candidate=0, origin=None if case.name == "memory-nullability" else "manual")
    add("desktop_recipes", id=44, app_name="fixture", intent="display", principle="sample",
        usage_count=0, source="manual")
    add("workflow_runs", id=51, session_id=1, kind="sample", title="fixture", goal="mock",
        rationale="sample", status="done", resume_count=0, rework_total=0, token_used=0,
        token_budget=100, workspace="synthetic/no-io", isolation="none", plan_rev=1, last_seq=0)
    add("workflow_nodes", id=52, run_id=51, node_key="n1", title="fixture", kind="note", task="text",
        status="done", attempt_no=1, rework_round=0, token_used=0, updated_seq=0)
    add("workflow_attempts", id=53, node_id=52, attempt_no=1, mode="manual", status="done")
    add("workflow_tool_calls", id=54, attempt_id=53, node_id=52, llm_call_id="sample", tool="fixture",
        args_preview="[]", status="done", started_at="2026-01-01T00:00:00Z")
    add("agents", id=60, session_id=1, turn_id=10, kind="sub", name="synthetic", status="done",
        subagent_role="writer", checkpoint_json='{"test":true}')
    add("tasks", id=61, session_id=1, turn_id=10, agent_id=60, kind="request",
        status="done", is_hidden=0, priority=1, title="兼容", token_usage=0, needs_review=0, estimate=3)
    add("artifacts", id=62, task_id=61, type="text", title="合成", files='["simulated"]')
    add("audit_logs", id=63, session_id=1, turn_id=10, action="fixture")
    add("usage_records", id=64, session_id=1, turn_id=10, agent_id=60, model_name="sample", gen_ms=111)
    add("scheduled_tasks", id=65, session_id=1, name="fixture", cron="0 0 1 1 *", prompt="none",
        enabled=0, missed_policy="skip", last_status="skipped")
    add("collaboration_rooms", id=66, project_id=1, title="fixture", members="[]", contexts="[]",
        updated=1, archived=1, pinned=0, default_mode="relay", roles_config="[]")
    add("collaboration_rounds", id=67, room_id=66, prompt="fixture", jobs="[]", started=1, running=0,
        mode="relay", resources="[]", plan="{}")
    add("rollback_writes", id=68, session_id=1, turn_id=10, tool="fixture", path="synthetic/never-read",
        binary=0, op="edit", old_content="旧", new_content="新")
    add("subagent_profiles", id=69, name="fixture", display_name="示例", revision=0, is_active=0)
    add("fixture_notes", id=80, note="extra value")
    c.commit()
    assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
    assert not c.execute("PRAGMA foreign_key_check").fetchall()


def source_bytes(db):
    return {p.name: sha256(p.read_bytes()).hexdigest() for p in (db, Path(str(db) + "-wal")) if p.exists()}


def inspect_rows(c):
    return {t: (tuple(col[1] for col in c.execute(f'PRAGMA table_info("{t}")')),
                c.execute(f'SELECT * FROM "{t}" ORDER BY id').fetchall()) for t in DATA}


def expected_shape(c, case, current, legacy):
    # Independent generator sanity check. A "refuse" fixture must actually
    # contain its intended historical conflict, not merely carry a label.
    existing = schema(c)
    if case.name == "malformed":
        assert set(existing) == {"unrelated.id", "unrelated.note"}
        return
    missing = current.keys() - existing.keys()
    assert missing == set(case.omitted) | {k for k in current if k.split(".")[0] in case.tables}
    differences = {k for k in existing.keys() & current.keys() if existing[k] != current[k]}
    expected = {"memory_entries.origin", "memory_entries.session_id"} if case.name == "memory-nullability" else set()
    assert differences == expected
    if expected:
        assert existing["memory_entries.session_id"][1] == 1
        assert existing["memory_entries.origin"][1] == 0
        assert c.execute("SELECT origin FROM memory_entries WHERE id=31").fetchone() == (None,)
    extra_required = {k for k in existing.keys() - current.keys()
                      if k.startswith("sessions.") and existing[k][1] and existing[k][2] is None}
    assert extra_required == ({"sessions.plan_restore_after_turn"} if case.name == "unknown-required" else set())
    interrupted = any(k.startswith("memory_entries__nullable_tmp.") for k in existing)
    assert interrupted == (case.name == "memory-interrupted")
    indexed = [r[2] for r in c.execute(f"PRAGMA index_info('{FIXTURE_INDEX}')")]
    if case.name == "missing-index":
        assert not indexed
    if case.name == "wrong-index":
        assert indexed == ["title"]
    extras = c.execute("SELECT type FROM sqlite_schema WHERE type IN ('trigger','view')").fetchall()
    assert extras == ([(case.name,)] if case.name in {"trigger", "view"} else [])
    virtual = c.execute("SELECT 1 FROM sqlite_schema WHERE sql LIKE 'CREATE VIRTUAL TABLE %'").fetchone()
    assert bool(virtual) == (case.name == "virtual")
    if case.expected == REFUSE:
        assert differences or extra_required or interrupted or (case.omitted - SAFE) or extras or virtual or indexed == ["title"]
    else:
        assert not (set(case.omitted) - legacy.keys())
        assert case.expected == (UPGRADE if missing or case.name == "missing-index" else NO_CHANGE)
    if case.wal:
        assert c.execute("SELECT title FROM sessions WHERE id=1").fetchone() == (WAL_TITLE,)


def verify_copy(path, previous, current, indexes):
    assert_root(path.parent)
    assert path.is_file() and not path.is_symlink()
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as c:
        assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not c.execute("PRAGMA foreign_key_check").fetchall()
        shape = schema(c)
        assert current.keys() <= shape.keys()
        assert {key for key in SAFE if shape[key][1] != current[key][1]} == set()
        assert shape["sessions.demo_note"][0] == "TEXT"
        idx = {r[0] for r in c.execute("SELECT name FROM sqlite_schema WHERE type='index'")}
        assert {"fixture_title", "fixture_note"} <= idx
        assert indexes <= idx, sorted(indexes - idx)
        assert [r[2] for r in c.execute(f"PRAGMA index_info('{FIXTURE_INDEX}')")] == ["url"]
        for table, (columns, before) in previous.items():
            names = ",".join('"' + k + '"' for k in columns)
            assert c.execute(f'SELECT {names} FROM "{table}" ORDER BY id').fetchall() == before, table
        assert c.execute("SELECT message_revision FROM sessions WHERE id=1").fetchone() == (0,)
        assert c.execute("SELECT deleted FROM messages WHERE id=21").fetchone() == (0,)
        assert c.execute("SELECT inherited FROM turns WHERE id=10").fetchone() == (0,)
        assert c.execute("SELECT is_worktree FROM projects WHERE id=1").fetchone() == (0,)
        assert c.execute("SELECT scope FROM desktop_recipes WHERE id=44").fetchone() == ("desktop",)
        assert c.execute("SELECT count(*) FROM browser_history").fetchone() == (0,)
        assert c.execute("SELECT count(*) FROM browser_bookmarks").fetchone() == (0,)
        assert c.execute("SELECT count(*) FROM sessions WHERE side_kind IS NOT NULL").fetchone() == (0,)
        assert c.execute("SELECT goal_status FROM sessions WHERE id=1").fetchone() == ("none",)
        assert c.execute("SELECT permission_mode FROM sessions ORDER BY id").fetchall() == [
            ("default",), ("accept_edits",), ("plan",), ("readonly",)]
        assert [r[2] for r in c.execute("PRAGMA index_info('fixture_title')")] == ["title"]
        assert [r[2] for r in c.execute("PRAGMA index_info('fixture_note')")] == ["note"]
        return inspect_rows(c)


def oracle(c, case, current, indexes, legacy):
    # Exercise the fixture itself against an independent in-memory DDL reference.
    if case.expected == REFUSE:
        return
    saved = inspect_rows(c)
    with closing(sqlite3.connect(":memory:")) as clone:
        c.backup(clone)
        for ddl in statements(TABLES):
            if re.match(r"CREATE TABLE (\w+) ", ddl).group(1) in case.tables:
                clone.execute(ddl)
        for key in sorted(case.omitted):
            table, column = key.split(".")
            clone.execute(f'ALTER TABLE "{table}" ADD COLUMN "{column}" {legacy[key]}')
        clone.executescript(INDEXES)
        assert current.keys() <= schema(clone).keys()
        assert indexes <= {r[0] for r in clone.execute("SELECT name FROM sqlite_schema WHERE type='index'")}
        for table, (columns, before) in saved.items():
            names = ",".join('"' + k + '"' for k in columns)
            assert clone.execute(f'SELECT {names} FROM "{table}" ORDER BY id').fetchall() == before
        assert not clone.execute("PRAGMA foreign_key_check").fetchall()
        assert clone.execute("SELECT scope FROM desktop_recipes WHERE id=44").fetchone() == ("desktop",)
        assert clone.execute("SELECT goal_status FROM sessions WHERE id=1").fetchone() == ("none",)
        assert clone.execute("SELECT deleted FROM messages WHERE id=21").fetchone() == (0,)
        assert clone.execute("SELECT inherited FROM turns WHERE id=10").fetchone() == (0,)

def cli(exe, db, *args, target=None, reject=False):
    root = db.parent
    assert_root(root)
    assert db.is_file() and not db.is_symlink()
    env = {k: v for k, v in os.environ.items() if k.upper() in
           {"PATH", "SYSTEMDRIVE", "SYSTEMROOT", "WINDIR", "LANG", "NUMBER_OF_PROCESSORS"}}
    env.update(TEMP=str(root), TMP=str(root), TMPDIR=str(root), HOME=str(root), USERPROFILE=str(root),
               LOCALAPPDATA=str(root), APPDATA=str(root), CHATCODER_SQLITE=str(db))
    if target is not None:
        assert target.parent in {root, root / "other"} and not target.is_symlink()
        env["CHATCODER_SQLITE_UPGRADE_TARGET"] = str(target)
    before = source_bytes(db)
    result = subprocess.run([str(exe), *args], cwd=root, env=env, stdin=subprocess.DEVNULL,
                            capture_output=True, timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    assert source_bytes(db) == before, "source or WAL modified"
    if reject:
        assert result.returncode != 0, ("unexpected acceptance", args)
        return
    assert len(result.stdout.strip().splitlines()) == 1, (result.returncode, "expected one JSON line")
    item = json.loads(result.stdout)
    assert item["source_untouched"] is True and isinstance(item["issues"], list)
    assert all(isinstance(item[k], list) for k in ("added_tables", "added_columns"))
    assert (item["supported"] is True) == (result.returncode == 0)
    assert item["schema_status"] in {NO_CHANGE, UPGRADE, REFUSE}
    return item


def check_plan(item, case, upgraded=False, missing_indexes=()):
    expected = NO_CHANGE if upgraded else case.expected
    assert item["schema_status"] == expected, (case.name, item)
    assert item["supported"] is (expected != REFUSE)
    assert item["changed"] is (upgraded and case.expected == UPGRADE)
    if expected != REFUSE:
        assert sorted(item["added_columns"]) == sorted(case.omitted), (case.name, item["added_columns"])
        assert sorted(item["added_tables"]) == sorted(case.tables)
        assert sorted(item["added_indexes"]) == sorted(missing_indexes), (case.name, item.get("added_indexes"))
    else:
        assert item["issues"]


def exercise(exe, db, c, case, current, indexes):
    out = db.parent / "out.db"
    present_indexes = {r[0] for r in c.execute("SELECT name FROM sqlite_schema WHERE type='index'")}
    missing_indexes = indexes - present_indexes
    check_plan(cli(exe, db, "--schema-check"), case, missing_indexes=missing_indexes)
    assert not out.exists()
    if case.expected == REFUSE:
        result = cli(exe, db, "--upgrade-schema", target=out)
        check_plan(result, case)
        assert not out.exists()
        assert not list(db.parent.glob("out.db*"))
        return
    previous = inspect_rows(c)
    check_plan(cli(exe, db, "--upgrade-schema", target=out), case, True, missing_indexes)
    next_rows = verify_copy(out, previous, current, indexes)
    present = Case("rechecked", NO_CHANGE)
    check_plan(cli(exe, out, "--schema-check"), present)
    second = db.parent / "second.db"
    check_plan(cli(exe, out, "--upgrade-schema", target=second), present, True)
    verify_copy(second, next_rows, current, indexes)
    if case.name == "expanded-wal":
        reopened_copy(second)
        refusal_matrix(exe, second)
    if case.wal:
        # No successful call may overwrite an existing file or run in server mode.
        sentinel = db.parent / "occupied.db"
        sentinel.write_bytes(b"new synthetic sentinel")
        cli(exe, db, "--upgrade-schema", target=db, reject=True)
        cli(exe, db, "--upgrade-schema", target=sentinel, reject=True)
        assert sentinel.read_bytes() == b"new synthetic sentinel"
        assert not list(sentinel.parent.glob("occupied.db-*"))
        cli(exe, db, "--upgrade-schema", reject=True)
        other = db.parent / "other"
        other.mkdir()
        cli(exe, db, "--upgrade-schema", target=other / "copy.db", reject=True)
        assert not list(other.iterdir())
        unused = db.parent / "unused.db"
        for flag in ("--writable", "--schema-check"):
            cli(exe, db, "--upgrade-schema", flag, target=unused, reject=True)
            assert not unused.exists()


def reopened_copy(path):
    """只写第二代测试副本。旧字段更新、新字段写入、提交及回滚分别关库后验证。"""
    assert_root(path.parent)
    assert path.name == "second.db" and not path.is_symlink()
    with closing(sqlite3.connect(path)) as c:
        c.execute("PRAGMA foreign_keys=ON")
        for query, expected in [
            ("SELECT pinned,title_source,workspace_root FROM sessions WHERE id=1", (0, "auto", None)),
            ("SELECT kind,is_hidden,needs_review,estimate FROM tasks WHERE id=61", ("request", 0, 0, None)),
            ("SELECT pinned,roles_config FROM collaboration_rooms WHERE id=66", (0, None)),
            ("SELECT revision,display_name,is_active FROM subagent_profiles WHERE id=69", (0, None, 0)),
            ("SELECT gen_ms FROM usage_records WHERE id=64", (None,)),
            ("SELECT enabled,last_status FROM scheduled_tasks WHERE id=65", (0, None)),
        ]:
            assert c.execute(query).fetchone() == expected
        c.execute("UPDATE sessions SET title=? WHERE id=1", ("旧端写回",))
        c.execute("INSERT INTO fixture_notes VALUES(81,'old-client')")
        c.commit()
    with closing(sqlite3.connect(path)) as c:
        c.execute("PRAGMA foreign_keys=ON")
        assert c.execute("SELECT title FROM sessions WHERE id=1").fetchone() == ("旧端写回",)
        c.execute("UPDATE sessions SET message_revision=message_revision+1,shared_context='[]' WHERE id=1")
        c.execute("UPDATE tasks SET estimate=123 WHERE id=61")
        c.execute("UPDATE usage_records SET gen_ms=321 WHERE id=64")
        c.execute("DELETE FROM fixture_notes WHERE id=81")
        c.commit()
        c.execute("UPDATE sessions SET title='未提交' WHERE id=1")
    with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as c:
        assert c.execute("SELECT title,message_revision,shared_context FROM sessions WHERE id=1").fetchone() == (
            "旧端写回", 1, "[]")
        assert c.execute("SELECT estimate FROM tasks WHERE id=61").fetchone() == (123,)
        assert c.execute("SELECT gen_ms FROM usage_records WHERE id=64").fetchone() == (321,)
        assert not c.execute("SELECT 1 FROM fixture_notes WHERE id=81").fetchone()
        assert c.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not c.execute("PRAGMA foreign_key_check").fetchall()


def refusal_matrix(exe, second):
    """额外约束、唯一键冲突、外键异常均应在发布前报告，不执行数据清理。"""
    assert_root(second.parent)
    for case, ddl, issue in (
        ("duplicates", "DROP INDEX ix_skills_name; INSERT INTO skills(name,source,is_active,auto_load) "
         "VALUES ('fixture','test',0,0),('fixture','test',0,0);", "duplicate_required_unique_key"),
        ("new-unique", "CREATE UNIQUE INDEX custom_limit ON sessions(title);", "unexpected_unique_index"),
        ("orphaned", "UPDATE messages SET session_id=99999 WHERE id=21;", "incompatible_references"),
        ("default", "ALTER TABLE tasks DROP COLUMN is_hidden; ALTER TABLE tasks ADD COLUMN "
         "is_hidden BOOLEAN DEFAULT 1 NOT NULL;", "incompatible_historical_default"),
    ):
        db = second.parent / (case + ".db")
        target = second.parent / (case + "-out.db")
        assert not db.exists() and not target.exists()
        with closing(sqlite3.connect(second.as_uri() + "?mode=ro", uri=True)) as src:
            with closing(sqlite3.connect(db)) as fixture:
                src.backup(fixture)
                fixture.execute("PRAGMA foreign_keys=OFF")
                fixture.executescript(ddl)
                fixture.commit()
        for result in [cli(exe, db, "--schema-check"), cli(exe, db, "--upgrade-schema", target=target)]:
            assert result["schema_status"] == REFUSE and result["issues"] == [issue], (case, result)
        assert not target.exists() and not list(second.parent.glob(".chatcoder-migration-*"))
    for suffix in ("-wal", "-shm", "-journal"):
        target = second.parent / ("fresh" + suffix + ".db")
        side = Path(str(target) + suffix)
        side.write_bytes(b"untouched")
        result = cli(exe, second, "--upgrade-schema", target=target)
        assert result["issues"] == ["target_exists"] and not target.exists()
        assert side.read_bytes() == b"untouched"


def main():
    if not __debug__:
        raise SystemExit("Do not disable assertions for the schema harness")
    parser = argparse.ArgumentParser()
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--fixtures-only", action="store_true", help="validate generated fixtures using in-memory DDL only")
    mode.add_argument("--exe", type=Path, help="native ChatCoder server implementing schema CLI")
    a = parser.parse_args()
    exe = a.exe.resolve(strict=True) if a.exe else None
    current, indexes, legacy, info = inventory()
    print("SCHEMA_INVENTORY=" + json.dumps(info, separators=(",", ":")), flush=True)
    count = 0
    for case in cases():
        with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-schema-") as tmp:
            root = Path(tmp).resolve()
            assert_root(root)
            db = root / "source.db"
            assert not db.exists()
            with closing(sqlite3.connect(db)) as c:
                c.execute("PRAGMA foreign_keys=ON")
                if case.wal:
                    assert c.execute("PRAGMA journal_mode=WAL").fetchone()[0] == "wal"
                    c.execute("PRAGMA wal_autocheckpoint=0")
                build(c, case)
                if case.wal:
                    assert WAL_TITLE.encode() in Path(str(db) + "-wal").read_bytes()
                    assert WAL_TITLE.encode() not in db.read_bytes()
                before = source_bytes(db)
                expected_shape(c, case, current, legacy)
                oracle(c, case, current, indexes, legacy)
                if exe:
                    exercise(exe, db, c, case, current, indexes)
                assert source_bytes(db) == before
            count += 1
            print("ok", case.name, case.expected, flush=True)
    print("PASS:", count, "schema cases;", "native CLI + fixtures" if exe else "fixtures only; native CLI NOT tested")


if __name__ == "__main__":
    main()
