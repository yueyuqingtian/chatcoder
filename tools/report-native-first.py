"""Independently recompute 20 fresh-launch distributions from bench-matrix-fresh.py."""
import argparse
from collections import Counter
import csv
from hashlib import sha256
import io
import json
import math
from pathlib import Path
from statistics import median


def digest(data):
    return sha256(data).hexdigest()


def table(blob, *, source=False):
    reader = csv.DictReader(io.StringIO(blob.decode("utf-8-sig")))
    entries = {}
    for row in reader:
        key = row["方法"], row["模板"]
        assert key not in entries and key[1].startswith("/")
        if source:
            assert int(row["异常场景"]) == 0
        entries[key] = row
    return entries


def run(folder, prefix, manifest):
    meta = (folder / "evidence.json").read_bytes()
    public = json.loads(meta)
    executable = json.loads(manifest.read_bytes())["files"]["chatcoder-native/chatcoder-server-rs.exe"]
    assert public["rankable"] and public["exe"] == executable
    trials = public["trials"]
    assert len(trials) == 20
    rows = []
    for i, trial in enumerate(trials, 1):
        assert trial["n"] == i
        blob = (folder / f"{i:02d}.csv").read_bytes()
        assert digest(blob) == trial["digest"]
        report = table(blob, source=True)
        assert len(report) == 406
        if rows:
            assert list(sorted(report)) == list(sorted(rows[0]))
        rows.append(report)
    fresh = (folder / "fresh.csv").read_bytes()
    assert digest(fresh) == public["summarySha256"]
    summary = table(fresh)
    positive = set(summary)
    for t in rows:
        assert positive == {k for k, r in t.items() if k[0] != "WS" and r["状态"] == "含成功样本"}
    assert Counter(k[0] for k in positive) == public["counts"]
    cases = {}
    for verb, route in sorted(positive):
        key = verb, route
        actual = summary[key]
        assert int(actual["独立轮次"]) == len(rows)
        row = {"方法": verb, "模板": route}
        for side in ("Python", "Rust"):
            numbers = [float(t[key][side+"首次ms"]) for t in rows]
            sizes = [int(t[key][side+"响应字节"]) for t in rows]
            assert all(math.isfinite(n) and n >= 0 for n in numbers)
            assert all(size >= 0 for size in sizes)
            assert round(median(numbers), 3) == float(actual[side+"首次P50ms"])
            assert round(sorted(numbers)[18], 3) == float(actual[side+"首次P95ms"])
            assert min(sizes) == int(actual[side+"最小字节"])
            assert max(sizes) == int(actual[side+"最大字节"])
            row[side+"首次ms"] = json.dumps(numbers, separators=(",", ":"))
            row[side+"响应字节"] = json.dumps(sizes, separators=(",", ":"))
        cases[key] = row
    for side in ("Python", "Rust"):
        rank = sorted(positive, key=lambda k: (-float(summary[k][side+"首次P95ms"]), k))
        assert all(int(summary[key][side+"首次排名"]) == n for n, key in enumerate(rank, 1))
    buf = io.StringIO()
    writer = csv.DictWriter(buf, fieldnames=["方法","模板","Python首次ms","Rust首次ms",
                                            "Python响应字节","Rust响应字节"], lineterminator="\n")
    writer.writeheader()
    writer.writerows(cases[key] for key in rank)
    result = {"fresh.csv":fresh, "vectors.csv":buf.getvalue().encode("utf-8-sig"),
              "evidence.json":meta}
    files = {prefix.with_name(prefix.name+"-"+n): data for n,data in result.items()}
    for path, data in files.items():
        assert not path.exists()
        assert all(v not in data for v in (b":\\", b"Bearer ", b"x-chatcoder-desktop"))
    for path, data in files.items():
        with path.open("xb") as stream:
            stream.write(data)
    return {
        "files":{p.name:digest(data) for p,data in files.items()},
        "requests":sum(r["requests"] for r in trials),
        "seconds":round(sum(r["wall_s"] for r in trials), 3),
        "counts": public["counts"],
        "rustP95Lower":sum(float(r["Rust首次P95ms"]) < float(r["Python首次P95ms"]) for r in summary.values()),
        "slowestRust":[(k, summary[k]["Rust首次P50ms"], summary[k]["Rust首次P95ms"]) for k in rank[:5]],
    }


if __name__ == "__main__":
    if not __debug__:
        raise SystemExit("use enabled assertions")
    cli = argparse.ArgumentParser()
    cli.add_argument("--folder", required=True, type=Path)
    cli.add_argument("--prefix", required=True, type=Path)
    cli.add_argument("--manifest", required=True, type=Path)
    args = cli.parse_args()
    print(json.dumps(run(args.folder, args.prefix, args.manifest), ensure_ascii=False))
