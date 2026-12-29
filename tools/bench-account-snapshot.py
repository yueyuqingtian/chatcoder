"""plan-20261216-87：仅用新建合成库；额度快照无网络、无写库，不实例化登录服务。"""
import argparse
from contextlib import closing
import json
import os
from pathlib import Path
import runpy
import sqlite3
import statistics
import subprocess
import sys
import tempfile
import time

TOOLS = Path(__file__).resolve().parent


def seed(db):
    q = {"plan_type": "fixture", "status": "low", "min_remaining_pct": 18, "ordinary_allowed": False,
         "credits": {"balance": 0, "unknown": "do-not-return"},
         "buckets": [{"id": "weekly", "remaining_pct": 18, "unknown": "do-not-return"}],
         "unknown": "do-not-return"}
    with closing(sqlite3.connect(db)) as c, c:
        c.executemany("""INSERT INTO collaboration_accounts
                 (id,provider,account_uid,label,email,plan_type,profile_dir,is_active,quota,quota_updated_at,created_at,updated_at)
                 VALUES(?,?,?,?,'','basic','never-used',?,?,100,1,2)""", [
            (1, "codex", "qa:one", "first", 0, json.dumps(q)),
            (2, "codex", "qa:two", "second", 1, None),
            (3, "antigravity", "antigravity:local:third", "third", 1,
             json.dumps(dict(q, account_uid="mismatch", email="ignore@example.invalid"))),
            (4, "antigravity", "antigravity:demo@example.invalid", "stale@example.invalid", 0,
             json.dumps(dict(q, account_uid="antigravity:demo@example.invalid"))),
            (5, "antigravity", "antigravity:local:plain", "plain", 0,
             json.dumps(dict(account_uid="antigravity:local:plain", status=17, email=12, plan_type=False, error=42))),
            (6, "antigravity", "antigravity:local:uid", "uid", 0,
             json.dumps(dict(account_uid="antigravity:local:uid"))),
        ])


def snapshot(db):
    with closing(sqlite3.connect(db)) as c:
        return c.execute("SELECT id,label,updated_at,quota,quota_updated_at,is_active FROM collaboration_accounts ORDER BY id").fetchall()


def exercise(base, db, rust):
    import httpx
    with httpx.Client(base_url=base + "/api/collaboration/", trust_env=False, timeout=12) as client:
        initial = snapshot(db)
        def query(suffix=""):
            r = client.get("accounts?snapshot=1" + suffix)
            assert r.status_code == 200, r.status_code
            assert all(t not in r.text for t in ("profile_dir", "never-used", "do-not-return", "ignore@example.invalid"))
            return r.json()
        listing = query()
        assert [a["id"] for a in listing] == [3, 4, 5, 6, 2, 1]
        assert all(a["quota_stale"] for a in listing)
        assert listing[0]["status"] == "unknown" and listing[0]["buckets"] == []
        assert listing[1]["label"] == "demo@example.invalid"
        assert listing[2]["plan_type"] == "basic" and listing[2]["error"] == ""
        assert listing[2]["email"] == "" and listing[3]["quota_stale"]
        assert listing[-1]["ordinary_allowed"] is False and listing[-1]["credits"] == {"balance": 0}
        subset = query("&provider=codex")
        assert subset == listing[-2:]
        assert client.get("accounts?snapshot=1&refresh=1").status_code == 422
        assert client.get("accounts?snapshot=1&provider=unexpected").status_code == 422
        samples = []
        for _ in range(24):
            start = time.perf_counter()
            assert query() == listing
            samples.append((time.perf_counter() - start) * 1000)
        assert snapshot(db) == initial
        print("rust" if rust else "python", "24x six saved records (client elapsed ms): p50",
              round(statistics.median(samples), 3), "p95", round(sorted(samples)[22], 3), flush=True)
        if rust:
            assert client.get("accounts").json() == listing
            assert client.get("accounts?refresh=1").status_code == 409
        denied = []
        for item, fields in [(1, {}), (1, {"label": "  "}), (1, {"label": "啊" * 121}),
                             (1, {"label": "ok", "extra": 1}), (9, {"label": "missing"})]:
            denied.append(client.patch(f"accounts/{item}", json=fields).status_code)
        assert denied == [422] * 4 + [404]
        assert snapshot(db) == initial
        r = client.patch("accounts/2", json={"label": "  中文标签 🎉  "})
        assert r.status_code == 200 and r.json()["label"] == "中文标签 🎉"
        changed = snapshot(db)
        assert changed[1][1] == "中文标签 🎉" and changed[1][2] > initial[1][2]
        assert changed[0] == initial[0] and changed[2:] == initial[2:] and changed[1][3:] == initial[1][3:]
        reply = r.json()
        assert reply.pop("updated_at") == changed[1][2]
        return listing, subset, denied, reply


async def exercise_panel(base, db, qa):
    import httpx
    from panel_case import verify_recovered
    out = []
    async with httpx.AsyncClient(base_url=base + "/api/", trust_env=False, timeout=12) as client:
        async def req(method, path, body=None):
            r = await client.request(method, path, json=body)
            assert r.status_code == 200, (method, path, r.status_code)
            out.append((method, path, qa.equivalent(r.json())))
            return r.json()
        await verify_recovered(req, db)
    return out


def run_case(exe, serving, matrix=False):
    sys.path.insert(0, str(TOOLS / "backend-qa"))
    import differential as qa
    assert qa.ROOT.parent.name.startswith("chatcoder-synthetic-") and Path.home().parent == qa.ROOT
    if serving:
        from app.services.collaboration import accounts
        async def blocked(*args, **kwargs):
            raise AssertionError("快照不可触发账号同步或调用外部服务")
        accounts.sync_local_accounts = accounts._probe_account_row = blocked
        qa.baseline_server()
        return
    results = []
    for name in ("python", "rust"):
        db = (qa.SEED if name == "python" else qa.COPY) if matrix else qa.HERE / f"{name}.db"
        assert not db.exists()
        os.environ["DATABASE_URL"] = f"sqlite+aiosqlite:///./{db.name}"
        with qa.start("fresh", {}, [str(exe), "--init-empty"], db):
            pass
        if not matrix:
            seed(db)
        cmd = [str(exe), "--writable"] if name == "rust" else [
            sys.executable, "-B", "-u", str(Path(__file__).resolve()), "--serve", "--exe", str(exe)]
        with qa.start(name, {}, cmd, db) as base:
            if matrix:
                import asyncio
                results.append(asyncio.run(exercise_panel(base, db, qa)))
            else:
                results.append(exercise(base, db, name == "rust"))
    if matrix:
        assert results[0] == results[1], [a[:2] for a, b in zip(*results) if a != b]
        print("paired panel matrix:", len(results[0]), "responses match")
        return
    assert results[0] == results[1], "快照或备注响应不一致"
    import httpx
    saved = snapshot(db)
    with qa.start("readonly", {}, [str(exe)], db) as base:
        with httpx.Client(base_url=base + "/api/collaboration/", trust_env=False) as client:
            assert client.get("accounts?snapshot=1").json()[-2]["label"] == "中文标签 🎉"
            assert client.patch("accounts/2", json={"label": "blocked"}).status_code == 403
    assert snapshot(db) == saved
    print("paired: projection, order, stale, mismatch, filtering, validation, rename, read-only passed")


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("--exe", type=Path, required=True)
    cli.add_argument("--serve", action="store_true")
    cli.add_argument("--case", action="store_true")
    cli.add_argument("--matrix", action="store_true", help="单独验证新增的面板主矩阵用例")
    args = cli.parse_args()
    target = args.exe.resolve(strict=True)
    if args.case or args.serve:
        run_case(target, args.serve, args.matrix)
    else:
        common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
        with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as name:
            root = Path(name).resolve() / "diff"
            common["source"](root, False)
            subprocess.run([sys.executable, "-B", "-u", str(Path(__file__).resolve()), "--case", "--exe", str(target),
                            *(["--matrix"] if args.matrix else [])],
                           cwd=root / "server", env=common["isolated_env"](root), timeout=160, check=True)
