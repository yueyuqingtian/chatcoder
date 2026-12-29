"""仅创建临时 SQLite，把当前老版 ORM + 启动迁移与指定 Rust 构建做成对验证。"""
import argparse
import asyncio
import hashlib
import json
import os
import secrets
from concurrent.futures import ThreadPoolExecutor
from http.client import HTTPConnection
from pathlib import Path
import sqlite3
import subprocess
import sys
import tempfile


ROOT = Path(__file__).resolve().parents[1]


def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()


async def create(file, migrations, populated):
    from app.persistence.database import Base
    from app.persistence import models  # noqa: F401
    from app.persistence.migrations import run_migrations
    from sqlalchemy.ext.asyncio import AsyncSession, create_async_engine

    engine = create_async_engine("sqlite+aiosqlite:///" + file.as_posix())
    try:
        async with engine.begin() as connection:
            await connection.run_sync(Base.metadata.create_all)
        if migrations:
            async with AsyncSession(engine) as session:
                result = await run_migrations(session)
                assert not result["errors"], result
    finally:
        await engine.dispose()
    if populated:
        db = sqlite3.connect(file)
        try:
            db.executescript("""
                INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree)
                  VALUES(1,'合成项目','synthetic',0,0,0,0);
                INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used)
                  VALUES(2,1,'合成会话','active',0,'agent',0,'none',0);
                INSERT INTO turns(id,session_id,status,token_usage) VALUES(3,2,'completed',0);
                INSERT INTO messages(id,session_id,turn_id,sender_type,msg_type,content,token_usage,deleted)
                  VALUES(4,2,3,'user','text','{"text":"原文"}',0,0);
                UPDATE messages SET content='{"text":"修改后"}' WHERE id=4;
                INSERT INTO scheduled_tasks(id,session_id,name,cron,prompt,enabled,missed_policy)
                    VALUES(11,2,'合成定时','* * * * *','不执行',1,'skip');
                INSERT INTO hook_configs(id,event,command,enabled,hook_type)
                    VALUES(12,'user_prompt_submit','synthetic-no-command',1,'command');
                INSERT INTO mcp_servers(id,name,source,transport,command,is_active)
                    VALUES(13,'合成扩展','local','stdio','synthetic-no-extension',1);
                INSERT INTO memory_entries(id,text,kind,usage_count,scope,candidate,keywords)
                    VALUES(1,'记忆原文','preference',1,'global',0,'合成关键词');
            """)
            db.commit()
        finally:
            db.close()


def reopen(exe, profile, previous=None):
    origin = "chatcoder-ui://workspace"
    token = secrets.token_hex(32)
    isolated = profile.parent / "closed-env"
    isolated.mkdir(exist_ok=True)
    env = dict(SystemRoot=os.environ["SystemRoot"], WINDIR=os.environ["SystemRoot"], PATH=str(isolated),
               HOME=str(isolated), USERPROFILE=str(isolated), APPDATA=str(isolated), LOCALAPPDATA=str(isolated),
               TMP=str(isolated), TEMP=str(isolated), SERVER_PORT="0", CHATCODER_DESKTOP_ORIGIN=origin,
               CHATCODER_DESKTOP_PROFILE=str(profile), CHATCODER_DESKTOP_TOKEN=token,
               CHATCODER_SQLITE=str(profile / "chatcoder.sqlite3"),
               CHATCODER_USER_CONFIG=str(profile / "settings.json"), CHATCODER_BUILD_REVISION=digest(exe))
    proc = subprocess.Popen([str(exe), "--writable"], cwd=isolated, env=env, stdout=subprocess.PIPE,
                            stderr=subprocess.PIPE, creationflags=subprocess.CREATE_NO_WINDOW)
    with ThreadPoolExecutor(max_workers=1) as pool:
        try:
            line = pool.submit(proc.stdout.readline).result(15)
            if not line:
                raise RuntimeError(proc.stderr.read(400).decode(errors="replace").replace(token, "<已隐藏>"))
            ready = json.loads(line)
            assert ready["pid"] == proc.pid and ready["writable"]
            def request(method, route, body=None, status=200):
                conn = HTTPConnection("127.0.0.1", ready["port"], timeout=10)
                try:
                    data = json.dumps(body).encode() if body is not None else None
                    conn.request(method, "/api/" + route, body=data,
                                 headers={"Origin": origin, "x-chatcoder-desktop": token, "Content-Type": "application/json"})
                    response = conn.getresponse()
                    reply = json.loads(response.read())
                    assert response.status == status, (route, response.status, reply.get("error") if isinstance(reply, dict) else None)
                    return reply
                finally:
                    conn.close()
            assert request("GET", "turns/sessions/2/messages")[0]["content"]["text"] == "修改后"
            def pending():
                rows = request("GET", "diagnostics?include_checkpoint_inventory=1")["pending_migration"]
                assert "synthetic-no-" not in json.dumps(rows)
                return {r["kind"]: r for r in rows}
            items = pending()
            if previous is None:
                assert set(items) == {"schedule", "hook", "mcp"}
                return items
            if previous == {}:
                assert set(items) == {"mcp"}
                return None
            assert set(items) == set(previous)
            request("PATCH", "hooks/12", {"enabled": True, "migration_review": previous["hook"]["review"]}, 409)
            request("PATCH", "hooks/12", {"command": "synthetic-no-command-updated"})
            request("PATCH", "hooks/12", {"enabled": True, "migration_review": items["hook"]["review"]}, 409)
            fresh = pending()
            for kind, route in (("schedule", "scheduled-tasks/11"), ("hook", "hooks/12")):
                payload = {"enabled": True, "migration_review": fresh[kind]["review"]}
                assert request("PATCH", route, payload)["enabled"] is True
                request("PATCH", route, payload, 409)
                assert request("PATCH", route, {"enabled": False})["enabled"] is False
            assert set(pending()) == {"mcp"}
            return {}
        finally:
            proc.terminate()
            proc.wait(timeout=15)
            proc.stdout.close()
            proc.stderr.close()


def check(exe, file, directory, expected, populated):
    env = {k:v for k,v in os.environ.items() if not k.upper().startswith("CHATCODER_")}
    target = directory / "copy.db"
    profile = directory / "profile"
    profile.mkdir()
    env.update(CHATCODER_SQLITE=str(file), CHATCODER_SQLITE_UPGRADE_TARGET=str(target),
               CHATCODER_UPGRADE_PROFILE_DIR=str(profile))
    before = digest(file)
    passed = True
    for arg in ("--schema-check", "--upgrade-schema", "--upgrade-to-profile"):
        assert env["CHATCODER_SQLITE"] == str(file)
        call = subprocess.run([str(exe), arg], cwd=directory, env=env, timeout=90,
                              capture_output=True, encoding="utf-8")
        assert digest(file) == before, "合成源库内容发生变化"
        reply = json.loads(call.stdout or call.stderr)
        print(file.stem, arg, call.returncode, reply.get("issues", reply.get("error", "已返回回执")))
        if (call.returncode == 0) != expected:
            passed = False
        if call.returncode == 0 and arg != "--schema-check":
            dst = target if arg == "--upgrade-schema" else profile / "chatcoder.sqlite3"
            if arg == "--upgrade-to-profile":
                assert reply["source_sha256_before"] == reply["source_sha256_after"] == before
                assert reply["target_sha256"] == digest(dst)
                assert reply["legacy_memory_index"] == (file.stem == "indexed")
                assert reply["legacy_revision_triggers"] == (file.stem != "empty")
                for field in ("projects_copied", "sessions_copied", "turns_copied", "messages_copied", "memories_copied"):
                    assert reply[field] == int(populated), (field, reply[field])
                assert reply["pending_automation"] == (3 if populated else 0)
            db = sqlite3.connect(dst.as_uri()+"?mode=ro", uri=True)
            try:
                assert db.execute("pragma integrity_check").fetchone()[0] == "ok"
                assert not db.execute("pragma foreign_key_check").fetchall()
                assert not db.execute("select name from sqlite_schema where type='trigger'").fetchall()
                if populated:
                    assert db.execute("select message_revision from sessions where id=2").fetchone() == (1,)
                    assert db.execute("select content from messages where id=4").fetchone() == ('{"text":"修改后"}',)
                    assert db.execute("select text from memory_entries").fetchone() == ("记忆原文",)
                    assert db.execute("select count(*) from audit_logs where action='native.migration.pending'").fetchone() == (3,)
                    for table, flag in (("scheduled_tasks", "enabled"), ("hook_configs", "enabled"), ("mcp_servers", "is_active")):
                        assert db.execute(f"select {flag} from {table}").fetchone() == (0,)
            finally:
                db.close()
            if populated and arg == "--upgrade-to-profile":
                choices = reopen(exe, profile)
                settled = reopen(exe, profile, choices)
                reopen(exe, profile, settled)
                assert digest(file) == before
                print(file.stem, "三次以桌面身份重开，原文与待恢复清单一致，拒绝过期、改写和重复确认")
    return passed


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("exe", type=Path)
    exe = parser.parse_args().exe.resolve(strict=True)
    print("Rust SHA256", digest(exe))
    sys.path.insert(0, str(ROOT / "server"))
    saved = Path.cwd()
    ok = True
    with tempfile.TemporaryDirectory(prefix="align23-orm-") as tmp:
        try:
            os.chdir(tmp)
            os.environ.update(DATABASE_URL="sqlite+aiosqlite:///:memory:", CHATCODER_SQLITE_POOL="0")
            for name in ("empty", "migrated", "messages", "indexed", "unknown"):
                directory = Path(tmp).resolve() / name
                directory.mkdir()
                src = directory / (name + ".db")
                populated = name in ("messages", "indexed")
                asyncio.run(create(src, name != "empty", populated))
                if name == "indexed":
                    db = sqlite3.connect(src)
                    db.executescript("""
                        ALTER TABLE sessions ADD COLUMN plan_restore_after_turn BOOLEAN DEFAULT 0 NOT NULL;
                        CREATE VIRTUAL TABLE memory_fts USING fts5(text, keywords, tokenize='trigram');
                        CREATE TABLE memory_fts_meta (key TEXT PRIMARY KEY, value TEXT);
                        INSERT INTO memory_fts(rowid,text,keywords) SELECT id,text,keywords FROM memory_entries;
                    """)
                    db.close()
                if name == "unknown":
                    db = sqlite3.connect(src)
                    db.execute("CREATE TRIGGER unknown AFTER UPDATE ON sessions BEGIN SELECT 1; END")
                    db.close()
                ok &= check(exe, src, directory, name != "unknown", populated)
        finally:
            os.chdir(saved)
    return 0 if ok else 1


if __name__ == "__main__":
    raise SystemExit(main())
