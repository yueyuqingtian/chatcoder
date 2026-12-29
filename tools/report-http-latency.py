"""离线合并同版服务契约与同版合成主差分，不把分发耗时、快照或缺测当 2xx 热读。"""
import argparse
from collections import Counter
import csv
import hashlib
import json
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
FOLDER = ROOT / "docs/refactor-handoffs/backend"
EXTRA = ("PATCH", "/api/exec-policy/{rule_id}")


def table(path):
    with path.open(encoding="utf-8-sig", newline="") as source:
        rows = list(csv.DictReader(source))
    by_id = {(row["方法"], row["模板"]): row for row in rows}
    assert len(rows) == len(by_id), f"{path.name}: 重复模板"
    return by_id


def verified(row):
    return row.get("状态") == "含成功样本" and int(row.get("异常场景", 0)) == 0


def score(row):
    if not row:
        return "扩展，未列入共享矩阵"
    if row["方法"] == "WS":
        return "另验事件"
    if int(row["异常场景"]):
        return "有差异，不排名"
    if not verified(row):
        return row["状态"]
    if not row.get("Python首次ms") or not row.get("Rust首次ms"):
        return "无直接读取（可能仅有快照）"
    n = min(int(row[s + "热次数"] or 0) for s in ("Python", "Rust"))
    if n >= 20:
        return "20+ 热样"
    return "仅首次" if n == 0 else "短样本"


def run(args):
    routes, native, prior = map(table, (args.routes, args.matrix, args.baseline))
    assert set(routes) == set(native) | {EXTRA} and EXTRA not in native
    keys = {key for key in routes if key[0] != "WS"}
    full = {key for key in keys if score(native.get(key)) == "20+ 热样"}
    ranks = {}
    for engine in ["Python", "Rust"]:
        order = sorted(full, key=lambda k: (-float(native[k][engine + "热P95ms"]), k))
        ranks[engine] = {key: rank for rank, key in enumerate(order, 1)}

    rows = []
    for key in sorted(keys, key=lambda k: (ranks["Python"].get(k, len(full) + 1), k)):
        route, measured = routes[key], native.get(key, {})
        base = prior.get(key)
        summary = {"方法": key[0], "模板": key[1], "服务形态": route["服务形态"],
                   "矩阵覆盖": score(measured), "分组": measured.get("分组", "exec-policy")}
        for field in ("一致成功场景", "一致4xx场景", "异常场景", "含快照样本"):
            summary[field] = measured.get(field, "")
        for engine in ("Python", "Rust"):
            summary[engine + "热P95排名"] = ranks[engine].get(key, "")
            for field in ("首次ms", "热次数", "热P50ms", "热P95ms", "响应字节"):
                label = engine + field
                summary[label] = measured.get(label, "") if verified(measured) else ""
            summary[engine + "上轮热P95ms"] = (
                base[engine + "热P95ms"] if score(base) == "20+ 热样" else ""
            )
        summary["网关选路P95微秒_非业务"] = route["网关选路P95微秒"]
        summary["契约SHA256"] = route["契约SHA256"]
        rows.append(summary)
    if args.output:
        with args.output.open("x", encoding="utf-8-sig", newline="") as dest:
            writer = csv.DictWriter(dest, fieldnames=rows[0].keys(), lineterminator="\n")
            writer.writeheader()
            writer.writerows(rows)
    return {
        "http": len(keys), "ws": len(routes) - len(keys), "ranked": len(full),
        "service": dict(Counter(row["服务形态"] for row in rows)),
        "controls": dict(Counter(row["矩阵覆盖"] for row in rows)),
        "hashes": {f.name: hashlib.sha256(f.read_bytes()).hexdigest()
                   for f in (args.routes, args.matrix, args.baseline)},
    }


if __name__ == "__main__":
    assert __debug__
    cli = argparse.ArgumentParser()
    cli.add_argument("--matrix", type=Path, default=FOLDER / "125-native.csv")
    cli.add_argument("--routes", type=Path, default=FOLDER / "125-default-routing.csv")
    cli.add_argument("--baseline", type=Path, default=FOLDER.parent / "backend-support/67-native120.csv")
    cli.add_argument("--output", type=Path)
    print(json.dumps(run(cli.parse_args()), ensure_ascii=False))

