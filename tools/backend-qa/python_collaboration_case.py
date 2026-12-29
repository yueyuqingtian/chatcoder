"""仅在临时用户检验协作快照；不启动执行节点、调度、Git 或外部服务。"""
from types import SimpleNamespace
import asyncio
import hashlib
import json
import math
import os
from pathlib import Path
import sqlite3
import statistics
import sys
from time import perf_counter_ns

WORK = Path.cwd().resolve()
LANE = WORK.parent
REPO = LANE / "workspace"
VERSION, POSITION, ROUNDS = sys.argv[1], int(sys.argv[2]), int(sys.argv[3])
assert LANE.parent.name.startswith("chatcoder-synthetic-collab-")
assert LANE.name == f"{POSITION}-{VERSION}" and WORK.name == "server"
assert Path(os.environ["WORKSPACE_ROOT"]).resolve() == REPO
assert Path(os.environ["USERPROFILE"]).resolve() == LANE / "profile"
assert not (WORK / ".env").exists() and not list(REPO.iterdir())
sys.path.insert(0, str(WORK))


def local_only(event, params):
    if event == "subprocess.Popen":
        raise RuntimeError("collaboration fixture must not start processes")
    if event == "socket.connect":
        # Windows asyncio 事件循环由本机 socketpair 唤醒，不允许任何外部地址。
        address = params[1]
        if not isinstance(address, tuple) or address[0] not in {"127.0.0.1", "::1"}:
            raise RuntimeError("collaboration fixture must not call external hosts")


sys.addaudithook(local_only)


async def run():
    from fastapi import HTTPException
    from sqlalchemy import event, select
    from app.persistence import database as db, write_engine
    from app.persistence.models.collaboration import Room, Round
    from app.persistence.models.project import Project
    from app.services.collaboration import runtime

    database = WORK / "qa_bench.db"
    assert Path(db.engine.url.database).resolve() == database and not database.exists()
    await db.init_db()
    runtime.now = lambda: 1200
    if VERSION == "B":
        from app.services.collaboration import runtime_run
        runtime_run.now = runtime.now
    runtime.settings.collab_handoff_rounds = 4

    def seed(conn):
        project = Project(name="A", path=str(REPO), rules_docs=["A" * 240000])
        conn.add(project)
        conn.flush()
        rooms = []
        members = [dict(agent=a, name="fixture", model="none", effort="low")
                   for a in ("codex", "chatcoder")]
        for i in range(ROUNDS + 4):
            room = Room(project_id=project.id, title="" if i <= 1 else "已有任务",
                        updated=42, members=members, contexts={"codex": "demo"}, archived=i == 3)
            conn.add(room)
            conn.flush()
            rooms.append(room.id)
            if i >= 4:
                for n in range(4):
                    jobs = [dict(agent="codex", context_id="demo", state="done", shared=True, text="一"),
                            dict(agent="chatcoder", state="done", shared=True, text="二")]
                    conn.add(Round(room_id=room.id, jobs=jobs, prompt=f"原任务{n}", running=False,
                                   mode="parallel", started=n, plan={"steps": ["p" * 131072]},
                                   resources={"files": ["r" * 131072]}))
        conn.commit()
        return rooms

    ids = await db.run_write_locked(seed)
    queries, outcomes, timing = [], [], {}
    writer = write_engine._ensure_engine()
    assert Path(writer.url.database).resolve() == database
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine, writer}:
        event.listen(engine, "before_cursor_execute", lambda *args: queries.append(args[2]))

    def record(value):
        outcomes.append(hashlib.sha256(json.dumps(value, ensure_ascii=False, sort_keys=True).encode()).hexdigest())

    def summarize(key, samples):
        times = sorted(ms for ms, _ in samples)
        counts = {n for _, n in samples}
        assert len(counts) == 1
        timing[key] = {"p50": round(statistics.median(times), 4),
                       "p95": round(times[math.ceil(len(times) * .95)-1], 4), "sql": counts.pop()}

    body = SimpleNamespace(targets=[], prompt="临时测试", mode="parallel", attachments=[])

    async def start(room_id, code=200):
        queries.clear()
        t = perf_counter_ns()
        try:
            item = await db.run_write_locked(runtime.begin(room_id, body))
        except HTTPException as exc:
            assert exc.status_code == code
            record([exc.status_code, exc.detail])
            return
        elapsed = (perf_counter_ns() - t) / 1e6
        assert code == 200
        assert any(q.startswith("SELECT") for q in queries)
        if VERSION == "B":
            assert not any("projects.rules_docs" in q for q in queries)
            assert not any("collaboration_rounds.plan" in q and q.startswith("SELECT") for q in queries)
        record([item.room.title, item.recent, item.snapshot()])
        return item, (elapsed, len(queries))

    await start(-1, 404)
    await start(ids[3], 404)
    item, _ = await start(ids[0])
    assert item.room.title == body.prompt
    await start(ids[0], 409)
    runtime.settings.collab_handoff_rounds = 0
    plain, _ = await start(ids[1])
    assert plain.room.title == body.prompt
    runtime.settings.collab_handoff_rounds = 4
    starts = []
    for rid in ids[4:]:
        item, stats = await start(rid)
        assert item.recent["codex"] and item.room.title == "已有任务"
        starts.append(stats)
    summarize("begin", starts)

    # 支持轮询和侧栏的 2048 条事件；成员标签仅用于本机渲染，不向任何上游提交请求。
    item.jobs[0]["state"] = "running"
    item.jobs[0]["tools"] = [{"seq": n, "type": "read", "text": "x" * 240}
                              for n in range(2048)]
    item.plan = {"steps": [{"name": "step", "index": i} for i in range(128)]}
    runtime.global_sockets.add(object())
    global_events, room_events = [], []
    runtime.push_global = global_events.append
    runtime.push_room = lambda rid, evt: room_events.append(evt) if runtime.room_sockets.get(rid) else None
    for key in ("sidebar", "room"):
        if key == "room":
            runtime.room_sockets[item.room.id].add(object())
        samples = []
        for n in range(ROUNDS):
            item.jobs[0]["text"] = str(n)
            t = perf_counter_ns()
            item.notify(urgent=True)
            samples.append(((perf_counter_ns() - t) / 1e6, 0))
            record([item._rev, global_events, room_events[-1:] if key == "room" else []])
            room_events.clear()
        summarize(key, samples)
    assert len(global_events) == 1

    async def current():
        async with db.async_session_factory() as conn:
            row = (await conn.execute(
                select(Round.jobs, Round.plan, Round.running, Room.contexts, Room.updated)
                .join(Room, Room.id == Round.room_id).where(Round.id == item.row_id)
            )).one()
            return list(row)

    await item.save()
    saves = []
    for n in range(ROUNDS):
        item.jobs[0]["text"] = f"保存 {n}"
        item.room.contexts["codex"] = f"demo-{n}"
        item.plan["rev"] = n
        final = n == ROUNDS - 1
        queries.clear()
        t = perf_counter_ns()
        await item.save(final=final)
        saves.append(((perf_counter_ns() - t) / 1e6, len(queries)))
        if VERSION == "B":
            selects = [q for q in queries if q.startswith("SELECT")]
            assert len(selects) == 1 and "collaboration_rounds.jobs" not in selects[0]
        saved = await current()
        assert saved == [item.jobs, item.plan, not final, item.room.contexts, 1200]
        record(saved)
    summarize("save", saves)

    # 错配房间和轮次不能覆盖彼此。
    other = item.room.id
    item.room.id = ids[0]
    item.jobs[0]["text"] = "错配数据"
    await item.save()
    item.room.id = other
    unchanged = await current()
    assert unchanged == saved
    record(unchanged)
    writer.dispose()
    await db.engine.dispose()
    await db.io_engine.dispose()
    with sqlite3.connect(database.as_uri() + "?mode=ro", uri=True) as conn:
        assert conn.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not conn.execute("PRAGMA foreign_key_check").fetchall()
    conn.close()
    return {"version": VERSION, "contract": hashlib.sha256(json.dumps(outcomes).encode()).hexdigest(),
            "cases": len(outcomes), "rounds": ROUNDS, "timing": timing}


if __name__ == "__main__":
    print("RESULT=" + json.dumps(asyncio.run(run())))
