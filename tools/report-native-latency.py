"""将受限 CLI 测量与当前纯 Rust 路由注册表逐行合并，不把旧网关选路当作实际业务。"""
import argparse
from collections import Counter
import csv
from hashlib import sha256
import json
from pathlib import Path
import runpy

prior = runpy.run_path(str(Path(__file__).with_name("report-http-latency.py")))
table, score = prior["table"], prior["score"]
EXTRA = prior["EXTRA"]


def read_registry(file, binary):
    with file.open(encoding="utf8", newline="") as data:
        inputs = list(csv.DictReader(data))
    assert inputs and all(r["二进制SHA256"] == binary for r in inputs)
    routes = {(r["method"], r["path"]): r for r in inputs}
    assert len(routes) == len(inputs) and EXTRA in routes
    return routes


def run(args):
    routes = read_registry(args.registry, args.sha256)
    native = table(args.matrix)
    base = table(args.baseline)
    assert set(routes) == set(native) | {EXTRA} and EXTRA not in native
    assert all(not int(row["异常场景"]) for row in native.values())
    for key, row in native.items():
        assert (row["状态"] == "未注册") == (routes[key]["本件注册状态"] == "未注册_无回退")
        assert row["分组"] == routes[key]["分组"] or key[0] == "WS"
    keys = {k for k in routes if k[0] != "WS"}
    ranked = {k for k in keys if score(native.get(k)) == "20+ 热样"}
    rank = {}
    for side in ("Rust", "Python"):
        order = sorted(ranked, key=lambda k: (-float(native[k][side+"热P95ms"]), k))
        rank[side] = {k: i for i, k in enumerate(order, 1)}
    summary = []
    for key in sorted(keys, key=lambda k: (rank["Rust"].get(k, len(ranked)+1), k)):
        row = native.get(key, {})
        old = base.get(key)
        reg = routes[key]
        line = {"方法": key[0], "模板": key[1], "分组": reg["分组"],
                "本件注册状态": reg["本件注册状态"], "CLI样本": score(row or None)}
        for field in ("一致成功场景", "一致4xx场景", "异常场景", "含快照样本"):
            line[field] = row.get(field, "")
        for side in ("Rust","Python"):
            line[side+"热P95排名"] = rank[side].get(key, "")
            for field in ("首次ms", "热次数", "热P50ms", "热P95ms", "响应字节"):
                label = side + field
                line[label] = row[label] if prior["verified"](row) else ""
            line[side+"旧热P95ms"] = old[side+"热P95ms"] if score(old) == "20+ 热样" else ""
        line["二进制SHA256"] = args.sha256
        summary.append(line)
    with args.output.open("x", encoding="utf-8-sig", newline="") as data:
        writer = csv.DictWriter(data, fieldnames=summary[0].keys(), lineterminator="\n")
        writer.writeheader()
        writer.writerows(summary)
    return {
        "http": len(keys), "ws": len(routes)-len(keys), "ranked": len(ranked),
        "cli": dict(Counter(row["CLI样本"] for row in summary)),
        "rustP95Lower": sum(float(native[k]["Rust热P95ms"]) < float(native[k]["Python热P95ms"]) for k in ranked),
        "hashes": {f.name: sha256(f.read_bytes()).hexdigest()
                   for f in (args.matrix, args.registry, args.baseline, args.output)},
    }


if __name__ == "__main__":
    assert __debug__
    cli = argparse.ArgumentParser()
    for arg in ("matrix","registry","baseline","output"):
        cli.add_argument("--"+arg, type=Path, required=True)
    cli.add_argument("--sha256", required=True)
    print(json.dumps(run(cli.parse_args()), ensure_ascii=False))
