"""每轮使用相同源快照和全新本地库，按首次正例分别汇总。绝不在真实对象上重复调用。"""
import argparse
from collections import Counter
from contextlib import contextmanager
import csv
from hashlib import file_digest, sha256
import json
from math import ceil
import os
from pathlib import Path
import runpy
import shutil
from statistics import median
import subprocess
import sys
import tempfile
from time import monotonic

TOOLS = Path(__file__).resolve().parent
BASE = TOOLS.parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
QA = TOOLS / "backend-qa"


def digest(path):
    with path.open("rb") as stream:
        return file_digest(stream, "sha256").hexdigest()


def fingerprint(source):
    records = {}
    for p in sorted(source.rglob("*")):
        assert not (p.is_symlink() or p.is_junction())
        if p.is_file():
            assert not p.name.startswith(".env")
            assert p.suffix.lower() not in {".sqlite", ".sqlite3", ".db", ".pem", ".key", ".log"}
            records[p.relative_to(source).as_posix()] = digest(p)
    return {"n": len(records), "sha256": sha256(json.dumps(records, sort_keys=True).encode()).hexdigest()}


@contextmanager
def fixed(exe, expected):
    assert exe.name == "chatcoder-server-rs.exe" and digest(exe) == expected
    with tempfile.TemporaryDirectory(prefix="chatcoder-matrix-source-") as td:
        root = Path(td).resolve()
        COMMON["source"](root, False)
        for item in [*QA.glob("*.py"), BASE / "server-rs/contracts.tsv",
                     BASE / "server/tests/fixtures/preview-styles.xls"]:
            assert item.is_file() and not item.is_symlink()
            target = root / item.relative_to(BASE)
            target.parent.mkdir(exist_ok=True, parents=True)
            shutil.copyfile(item, target)
        shutil.copyfile(exe, root / exe.name)
        assert digest(root / exe.name) == expected
        signature = {"all": fingerprint(root), "app": fingerprint(root / "server/app"),
                     "tests": fingerprint(root / "tools/backend-qa")}
        print("frozen", signature, flush=True)
        yield root, signature
        assert signature["all"] == fingerprint(root), "固定源或脚本被改变"


def run(root, dest, index):
    start = monotonic()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as name:
        lane = Path(name).resolve() / "diff"
        shutil.copytree(root / "server/app", lane / "server/app")
        assert not (lane / "server/.env").exists()
        env = COMMON["isolated_env"](lane)
        env.pop("CHATCODER_QA_PROOF", None)
        env.update(GIT_TERMINAL_PROMPT="0", GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="file",
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
                   NO_PROXY="127.0.0.1,localhost")
        # 同前序主差分的 quick 模式：完整请求序列各一次，禁用可选热读，不重复写某个对象。
        process = subprocess.run([sys.executable, "-B", "-u", root / "tools/backend-qa/differential.py",
                                  root / "chatcoder-server-rs.exe", "0"],
                                 cwd=lane / "server", env=env, stdin=subprocess.DEVNULL,
                                 capture_output=True, timeout=720, creationflags=subprocess.CREATE_NO_WINDOW)
        if process.returncode:
            stderr = process.stderr.decode("utf8", "replace").replace(str(root), "<source>")
            print(stderr.replace(str(lane), "<synthetic>")[-900:], flush=True)
            raise RuntimeError(f"第 {index} 次差分未通过；不写入本次记录")
        result = json.loads((lane / "result.json").read_bytes())
        assert not result["issues"] and result["rounds"] == 0
        matrix = lane / "native-operations.csv"
        rows = list(csv.DictReader(matrix.read_text(encoding="utf-8-sig").splitlines()))
        assert len(rows) == len({(r["方法"], r["模板"]) for r in rows}) == 406
        assert not any(int(row["异常场景"]) for row in rows)
        target = dest / f"{index:02d}.csv"
        with target.open("xb") as out:
            out.write(matrix.read_bytes())
        mark = {"n": index, "requests": result["total"], "digest": digest(target),
                "wall_s": round(monotonic() - start, 3)}
    print("fresh", mark, flush=True)
    return mark


def summary(dest, runs):
    # 合同模板、两端首个成功非快照场景由 routes_report 固定；失败、4xx 与 WS 不填零。
    tables = []
    for trial in runs:
        path = dest / f'{trial["n"]:02d}.csv'
        assert digest(path) == trial["digest"]
        with path.open(encoding="utf-8-sig") as f:
            tables.append({(row["方法"], row["模板"]): row for row in csv.DictReader(f)})
    assert all(rows.keys() == tables[0].keys() for rows in tables)
    picked = []
    for key in sorted(tables[0]):
        if key[0] == "WS":
            continue
        cases = [rows[key] for rows in tables]
        if cases[0]["状态"] != "含成功样本":
            continue
        for attr in ("状态", "一致成功场景", "一致4xx场景", "含快照样本"):
            assert len({r[attr] for r in cases}) == 1, (key, attr)
        row = {"方法": key[0], "模板": key[1], "分组": cases[0]["分组"], "独立轮次": len(cases)}
        for engine in ("Python", "Rust"):
            values = sorted(float(r[engine + "首次ms"]) for r in cases)
            sizes = [int(r[engine + "响应字节"]) for r in cases]
            row[engine + "首次P50ms"] = round(median(values), 3)
            row[engine + "首次P95ms"] = round(values[ceil(.95 * len(values)) - 1], 3)
            row[engine + "最小字节"] = min(sizes)
            row[engine + "最大字节"] = max(sizes)
        picked.append(row)
    for engine in ("Rust", "Python"):
        picked.sort(key=lambda r: (-r[engine + "首次P95ms"], r["方法"], r["模板"]))
        for rank, row in enumerate(picked, 1):
            row[engine + "首次排名"] = rank
    with (dest / "fresh.csv").open("x", encoding="utf-8-sig", newline="") as out:
        writer = csv.DictWriter(out, fieldnames=picked[0].keys())
        writer.writeheader()
        writer.writerows(picked)
    return dict(Counter(row["方法"] for row in picked))


def main():
    if not __debug__ or os.name != "nt":
        raise SystemExit("需要启用断言和 Windows 隔离工作环境")
    cli = argparse.ArgumentParser()
    cli.add_argument("--exe", type=Path, required=True)
    cli.add_argument("--sha256", required=True)
    cli.add_argument("--runs", type=int, choices=(1, 2, 20), default=20)
    cli.add_argument("--output", type=Path, required=True)
    args = cli.parse_args()
    dest = args.output.absolute()
    assert dest.resolve() == dest and not dest.exists()
    dest.mkdir(exist_ok=False)
    runs = []
    with fixed(args.exe.resolve(strict=True), args.sha256.lower()) as (root, signature):
        for i in range(args.runs):
            runs.append(run(root, dest, i + 1))
            with (dest / "progress.jsonl").open("a", encoding="utf8") as progress:
                progress.write(json.dumps({"inputs": signature, "trial": runs[-1]}) + "\n")
    inventory = summary(dest, runs)
    evidence = {"inputs": signature, "exe": args.sha256.lower(), "trials": runs,
                "counts": inventory, "rankable": len(runs) >= 20,
                "summarySha256": digest(dest / "fresh.csv")}
    with (dest / "evidence.json").open("x", encoding="utf8") as out:
        json.dump(evidence, out, ensure_ascii=False, indent=2)
    print("fresh summary", inventory, evidence["summarySha256"])


if __name__ == "__main__":
    main()
