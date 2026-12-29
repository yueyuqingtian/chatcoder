"""只比较协作摘要的文件展示，合成字典，不导入模型、账号服务或真实数据库。"""
from __future__ import annotations

import argparse
import ast
import hashlib
import json
import math
from pathlib import Path
import random
import statistics
import subprocess
import time
import tracemalloc
from types import SimpleNamespace

BASE = "e24114a6d85060fd9636c0479132807f63c35a0c"
OLD = "67f321a989bd3cf45ef7313ef5e476c38598f66cd38ea64a92c46936941c7792"
MODULES = Path("server/app/services/collaboration")
NAME = "build_resume_summary"


def summary(old: bool):
    if old:
        ref = f"{BASE}:{(MODULES / 'accounts.py').as_posix()}"
        data = subprocess.check_output(
            ["git", "--no-optional-locks", "--no-lazy-fetch", "cat-file", "blob", ref],
            timeout=15, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        code = data.decode("utf-8-sig")
        names = {NAME}
    else:
        code = (Path(__file__).resolve().parents[1] / MODULES / "summary_view.py").read_text(encoding="utf8")
        names = {NAME, "_append_file_names"}
    tree = ast.parse(code)
    definitions = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name in names]
    assert {n.name for n in definitions} == names
    if old:
        node = definitions[0]
        lines = "\n".join(code.splitlines()[node.lineno - 1:node.end_lineno])
        assert hashlib.sha256(lines.encode()).hexdigest() == OLD
    else:
        limit = next(n for n in tree.body if isinstance(n, ast.Assign)
                     and isinstance(n.targets[0], ast.Name) and n.targets[0].id == "_FILE_LIMIT")
        assert ast.literal_eval(limit.value) == 24
        definitions.insert(0, limit)
    # 显示名与预览均用同一无副作用映射；只载入选中的纯格式化函数。
    ns = {"catalog": SimpleNamespace(NAMES={"demo": "test"}), "preview": lambda s, n: str(s or "")[:n]}
    exec(compile(ast.Module(body=definitions, type_ignores=[]), "<summary>", "exec"), ns)
    return ns[NAME]


def fixture(count, repeated=False):
    jobs = []
    for i in range(4):
        paths = [f"demo/{i}/{(n % 3 if repeated else n)}.py" for n in range(count)]
        jobs.append({
            "agent": "demo", "state": ("done", "failed", "queued", "done")[i],
            "text": f"job {i}", "role_name": f"role {i}", "error": "note" if i == 1 else "",
            "files": ["", None, *paths],
            "file_changes": [None, {}, *({"path": p} for p in paths)],
        })
    rounds = [SimpleNamespace(id=i, prompt=f"goal {i}", jobs=[]) for i in (2, 3, 1)]
    rounds.append(SimpleNamespace(id=4, prompt="current", jobs=jobs, plan={"steps": [{"title": "item"}]}))
    return SimpleNamespace(contexts={}), rounds, "demo"


def measure(fn, args, rounds):
    expected = fn(*args)
    samples = []
    for _ in range(rounds):
        started = time.perf_counter_ns()
        got = fn(*args)
        samples.append((time.perf_counter_ns() - started) / 1e6)
        assert got == expected
    tracemalloc.start()
    try:
        got = fn(*args)
        peak = tracemalloc.get_traced_memory()[1]
    finally:
        tracemalloc.stop()
    assert got == expected
    return {"p50_ms": round(statistics.median(samples), 4),
            "p95_ms": round(sorted(samples)[math.ceil(rounds * .95) - 1], 4), "peak_bytes": peak}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=40, choices=range(2, 401))
    args = parser.parse_args()
    if not __debug__:
        raise SystemExit("需启用断言")
    old, new = summary(True), summary(False)
    rng = random.Random(110)
    contract = hashlib.sha256()
    cases = 0
    for n in [0, 1, 2, 5, 6, 7, 23, 24, 25, 256, *[rng.randrange(200) for _ in range(20)]]:
        for repeated in [True, False]:
            req = fixture(n, repeated)
            rng.shuffle(req[1])
            for rid in [None, 1, 4, 1000]:
                ref = old(*req, round_id=rid)
                assert new(*req, round_id=rid) == ref
                contract.update(json.dumps(ref, ensure_ascii=False).encode())
                cases += 1
    report = {"base": BASE, "cases": cases, "rounds": args.rounds, "digest": contract.hexdigest()}
    for key, n in (("small", 3), ("wide", 8192)):
        req = fixture(n)
        assert old(*req) == new(*req)
        report[key] = [measure(fn, req, args.rounds) for fn in [old, new, new, old]]
    print("VIEWS_JSON=" + json.dumps(report))


if __name__ == "__main__":
    main()
