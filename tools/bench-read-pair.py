"""plan-20261216-native-qa：同一合成仓库、多级目录、临时新库，两版交错强读；严禁缓存。"""
import argparse
import json
import os
import runpy
import sqlite3
import subprocess
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing
from pathlib import Path

TOOLS = Path(__file__).resolve().parent
GIT = runpy.run_path(str(TOOLS / "bench-git-discovery.py"))
MSG = runpy.run_path(str(TOOLS / "bench-message-batch.py"))
SUMMARY = MSG["summary"]
DIGEST = runpy.run_path(str(TOOLS / "bench-native-package.py"))["digest"]
CHECKS = (
    "preview/comparison?project_id=1&room_id=1&path=test.txt&staged=true",
    "preview/comparison?project_id=1&room_id=1&path=test.txt&staged=false",
    "git/repos?project_id=1",
    "workflows/20/drift/diff?path=test.txt",
)
KEYS = ("staged", "unstaged", "repos", "drift")


def setup(client, db, repo):
    pid = client.post("projects", json={"name": "demo", "path": str(repo)}).raise_for_status()
    assert pid.json()["id"] == 1
    prior = json.dumps({"v": 2, "head": None, "files": {"test.txt": "previous"},
                        "contents": {"test.txt": "previous\n"}})
    with closing(sqlite3.connect(db)) as c, c:
        c.execute("PRAGMA foreign_keys=ON")
        c.execute("""INSERT INTO collaboration_rooms(
            id,project_id,title,members,contexts,updated,archived,pinned,default_mode)
            VALUES(1,1,'QA','[]','[]',0,0,0,'qa')""")
        c.execute("""INSERT INTO sessions(id,project_id,status,pinned,permission_mode,
            last_prompt_tokens,goal_status,goal_turns_used) VALUES(1,1,'idle',0,'default',0,'none',0)""")
        c.executemany("""INSERT INTO workflow_runs(id,session_id,parent_run_id,kind,title,goal,
            rationale,status,resume_count,rework_total,token_used,token_budget,workspace,isolation,
            plan_rev,last_seq,fingerprint_json)
            VALUES(?,1,?,?,'fixture','qa','qa','paused',0,0,0,100,?,'shared',1,1,?)""",
                      [(20, None, "program", str(repo), prior), (21, 20, "flow", str(repo), None)])
        c.execute("""INSERT INTO workflow_nodes(id,run_id,node_key,title,kind,task,status,
            attempt_no,rework_round,token_used,updated_seq,write_scope_json)
            VALUES(52,21,'qa','qa','execute','fixture','pending',0,0,0,1,?)""",
                  (json.dumps(["test.txt", "z/*.txt"]),))
        assert not c.execute("PRAGMA foreign_key_check").fetchall()


def stage(repo, env, version):
    sample = repo / "test.txt"
    sample.write_text(f"index {version}\n", encoding="utf8", newline="\n")
    subprocess.run(["git", "--literal-pathspecs", "-c", "core.autocrlf=false", "add", "--", "test.txt"],
                   cwd=repo, stdin=subprocess.DEVNULL, env=env, capture_output=True, timeout=15,
                   check=True, creationflags=subprocess.CREATE_NO_WINDOW)
    sample.write_text(f"working {version}\n", encoding="utf8", newline="\n")


def read(client, i, version):
    start = time.perf_counter_ns()
    reply = client.get(CHECKS[i]).raise_for_status()
    elapsed = (time.perf_counter_ns() - start) / 1e6
    result = reply.json()
    if i == 0:
        assert result["before"] is None and result["after"] == f"index {version}\n"
    if i == 1:
        assert result["before"] == f"index {version}\n" and result["after"] == f"working {version}\n"
    if i == 2:
        assert [row["rel"] for row in result] == ["", "apps/a", "apps/b", "nested"]
        assert all(row["changes"] > 0 for row in result)
    if i == 3:
        assert result["status"] == "modified" and f"+working {version}" in result["diff"]
    return reply.content, elapsed


def main():
    if not __debug__ or os.name != "nt":
        raise SystemExit("Windows 和 Python 断言必需")
    p = argparse.ArgumentParser()
    p.add_argument("--baseline-exe", type=Path, required=True)
    p.add_argument("--exe", type=Path, required=True)
    p.add_argument("--rounds", type=int, choices=range(2, 101), default=20)
    a = p.parse_args()
    files = [f.resolve(strict=True) for f in (a.baseline_exe, a.exe)]
    assert files[0] != files[1] and all(f.name == "chatcoder-server-rs.exe" for f in files)
    report = {"exe": [DIGEST(f) for f in files], "rounds": a.rounds}
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-pair-") as tmp, ExitStack() as stack:
        root = Path(tmp).resolve()
        assert root.name.startswith("chatcoder-synthetic-pair-")
        env = GIT["LINK"]["COMMON"]["isolated_env"](root)
        env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0")
        repo = GIT["seed"](root, env)
        extra = repo / "z"
        extra.mkdir()
        for i in range(60):
            (extra / f"{i}.txt").write_text("fixture\n", encoding="ascii")
        clients = []
        for n, exe in enumerate(files):
            home = root / f"side{n}"
            client = stack.enter_context(GIT["launch"](exe, home, env))
            setup(client, home / "fixture.db", repo)
            clients.append(client)
        version = 0
        stage(repo, env, version)
        for i, key in enumerate(KEYS):
            starts = [GIT["launches"](c) for c in clients]
            first = [read(c, i, version) for c in clients]
            assert first[0][0] == first[1][0]
            elapsed = [[], []]
            for n in range(a.rounds):
                if n == a.rounds // 2:
                    version += 1
                    stage(repo, env, version)
                    (repo / "nested" / f"draft{version}.txt").write_text("new", encoding="ascii")
                pair = []
                for side in ((0, 1) if n % 2 == 0 else (1, 0)):
                    payload, millis = read(clients[side], i, version)
                    elapsed[side].append(millis)
                    pair.append(payload)
                assert pair[0] == pair[1]
            counts = [GIT["launches"](c) - initial for c, initial in zip(clients, starts, strict=True)]
            expected = [(2, 2), (2, 2), (4, 4), (1, 0)][i]
            assert counts == [k * (a.rounds + 1) for k in expected], (counts, expected)
            report[key] = [{"ms": SUMMARY(t), "starts": count}
                           for t, count in zip(elapsed, counts, strict=True)]
            print(key, report[key], flush=True)
        # 超过四个进程名额时应退回串行，不得死锁、跨请求混用对象或返回旧版本。
        with ThreadPoolExecutor(8) as pool:
            for c in clients:
                burst = list(pool.map(lambda i, client=c: read(client, i % 2, version), range(8)))
                assert all(body == burst[i % 2][0] for i, (body, _) in enumerate(burst))
        assert report["exe"] == [DIGEST(f) for f in files]
    print("PAIR_JSON=" + json.dumps(report, separators=(",", ":")))
    print("PASS: no snapshots; external index update visible; eight parallel comparisons")


if __name__ == "__main__":
    main()
