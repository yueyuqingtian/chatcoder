"""402 项以外的 PATCH：只在全新的离线合成库中修改否决项说明，绝不执行命令。"""
import argparse
import asyncio
from contextlib import closing
from hashlib import sha256
import json
import os
from pathlib import Path
import runpy
import sqlite3
import subprocess
import sys
import tempfile
from time import perf_counter_ns

import httpx

TOOLS = Path(__file__).resolve().parent
STATS = runpy.run_path(str(TOOLS / "bench-git-details.py"))["stats"]
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
URL = "/api/exec-policy"
BODY = {"command_pattern": "qa-deny-note", "decision": "deny", "justification": "临时合成", "tool_name": None}


async def sample(origin, rounds):
    assert origin.startswith("http://127.0.0.1:")
    async with httpx.AsyncClient(base_url=origin, trust_env=False, timeout=20) as client:
        before = (await client.get(URL)).raise_for_status().json()
        original = (await client.post(URL, json=BODY)).raise_for_status().json()
        path = f"{URL}/{original['id']}"
        assert original == {**BODY, "id": original["id"], "session_id": None}
        assert (await client.get(URL)).json() == before + [original]
        sizes, responses = [], []
        calls = 0

        async def update(expected, note):
            nonlocal calls
            payload = {**BODY, "expected": expected, "justification": note}
            start = perf_counter_ns()
            res = await client.patch(path, json=payload)
            ms = (perf_counter_ns() - start) / 1e6
            calls += 1
            assert res.status_code in (200, 409)
            if res.status_code == 200:
                assert res.json() == {**expected, "justification": note}
                sizes.append(len(res.content))
            return res, ms

        previous = original
        serial, winners, conflicts = [], [], []
        for i in range(rounds + 1):
            reply, elapsed = await update(previous, f"单写-{i:03d}")
            assert reply.status_code == 200
            previous = reply.json()
            responses.append(previous)
            if i:
                serial.append(elapsed)
            else:
                first = elapsed
        for i in range(rounds):
            notes = [f"竞争-{i:03d}-{j}" for j in range(4)]
            group = await asyncio.gather(*(update(previous, note) for note in notes))
            outcomes = sorted(res.status_code for res, _ in group)
            assert outcomes == [200, 409, 409, 409], outcomes
            for res, elapsed in group:
                if res.status_code == 200:
                    previous = res.json()
                    assert previous["justification"] in notes
                    winners.append(elapsed)
                else:
                    conflicts.append(elapsed)
            assert (await client.get(URL)).raise_for_status().json() == before + [previous]
        stale, _ = await update(original, "已过期")
        assert stale.status_code == 409
        assert (await client.get(URL)).json() == before + [previous]
        return {"first_ms": round(first, 3), "hot": STATS(serial), "four_ok": STATS(winners),
                "four_conflicts": STATS(conflicts), "stale": 409, "patch_count": calls,
                "ok_bytes": [min(sizes), max(sizes)],
                "semantic_sha256": sha256(json.dumps(responses, sort_keys=True).encode()).hexdigest()}


def child(exe, side, rounds):
    sys.path.insert(0, str(TOOLS / "backend-qa"))
    import differential as qa

    assert Path.home().parent == qa.ROOT and qa.ROOT.parent.name.startswith("chatcoder-synthetic-")
    assert qa.HERE == qa.ROOT / "server" and not (qa.HERE / ".env").exists() and not qa.SEED.exists()
    assert os.environ["DATABASE_URL"] == "sqlite+aiosqlite:///./qa_bench.db"
    with qa.start("fresh", {}, [str(exe), "--init-empty"], qa.SEED):
        pass
    cmd = [sys.executable, "-B", "-u", qa.__file__, "serve"] if side == "python" else [str(exe), "--writable"]
    def verify(db):
        assert db.execute("PRAGMA integrity_check").fetchall() == [("ok",)]
        assert not db.execute("PRAGMA foreign_key_check").fetchall()
        row = db.execute("SELECT decision, justification FROM exec_policy_rules WHERE command_pattern=?",
                         (BODY["command_pattern"],)).fetchall()
        assert len(row) == 1 and row[0][0] == "deny" and row[0][1].startswith(f"竞争-{rounds - 1:03d}-")

    # 先在正常服务期间检查落库，并跨测试进程关闭保有只读检查连接，避免 Windows WAL 清理竞争。
    with closing(sqlite3.connect(qa.SEED)) as db:
        db.execute("PRAGMA query_only=ON")
        with qa.start(side, {}, cmd, qa.SEED) as url:
            result = asyncio.run(sample(url, rounds))
            verify(db)
        verify(db)
    with closing(sqlite3.connect(qa.SEED)) as db:
        db.execute("PRAGMA query_only=ON")
        verify(db)
    result["side"] = side
    print("EVIDENCE=" + json.dumps(result), flush=True)


def main():
    assert __debug__
    cli = argparse.ArgumentParser()
    cli.add_argument("--side", choices=("python", "rust"))
    cli.add_argument("--exe", type=Path, required=True)
    cli.add_argument("--sha256", required=True)
    cli.add_argument("--rounds", type=int, default=24, choices=(20, 24, 40))
    args = cli.parse_args()
    exe = args.exe.resolve(strict=True)
    assert exe.name == "chatcoder-server-rs.exe" and sha256(exe.read_bytes()).hexdigest() == args.sha256.lower()
    if args.side:
        child(exe, args.side, args.rounds)
        return
    results = []
    for side in ("python", "rust", "rust", "python"):
        with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as td:
            root = Path(td).resolve() / "diff"
            COMMON["source"](root, False)
            env = COMMON["isolated_env"](root)
            env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", NO_PROXY="127.0.0.1,localhost",
                       HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
            cmd = [sys.executable, "-I", "-B", "-X", "utf8", "-u", str(Path(__file__).resolve()),
                   "--side", side, "--exe", str(exe), "--sha256", args.sha256, "--rounds", str(args.rounds)]
            proc = subprocess.run(cmd, cwd=root / "server", env=env, stdin=subprocess.DEVNULL,
                                  capture_output=True, timeout=160)
            if proc.returncode:
                print(proc.stderr.decode("utf8", "replace").replace(str(root), "<fixture>")[-1000:])
                raise RuntimeError(side)
            data = json.loads(proc.stdout.decode("utf8").rsplit("EVIDENCE=", 1)[1])
            print(side, data["hot"], data["four_ok"], data["four_conflicts"], flush=True)
            results.append(data)
    assert len({r["semantic_sha256"] for r in results}) == 1
    evidence = {"exe": args.sha256.lower(), "route": "PATCH " + URL + "/{rule_id}", "trials": results}
    print("WIRE_JSON=" + json.dumps(evidence))


if __name__ == "__main__":
    main()

