"""给既有 HTTP 证据表加上专项数字样本。只读同批证明，不读运行目录、正文或日志。"""
import argparse
from collections import Counter, defaultdict
import csv
from hashlib import sha256
import io
import json
from pathlib import Path
import re
import tempfile


def digest(file):
    return sha256(file.read_bytes()).hexdigest()


def read_table(file):
    with file.open(encoding="utf-8-sig", newline="") as fh:
        rows = list(csv.DictReader(fh))
    by_route = {r["方法"] + " " + r["模板"]: r for r in rows}
    assert len(by_route) == len(rows)
    return by_route


def inputs(args, stamp, known):
    seen, links = set(), defaultdict(dict)
    for token in args.proof:
        assert re.fullmatch(r"chatcoder-proof-[0-9a-f]{32}", token)
        file = Path(tempfile.gettempdir()).resolve() / token / "proof.json"
        assert file.resolve(strict=True) == file
        data = json.loads(file.read_bytes())
        tag = data["case"]
        assert tag not in seen and tag != "desktop"
        assert data["sha256"] == stamp["exe_sha256"]
        assert digest(file) == stamp["fixtures"][tag]["proof_sha256"]
        seen.add(tag)
        for route, samples in data["samples"].items():
            assert route in known and samples and data["routes"][route][0] > 0
            assert all(0 <= s["first_ms"] < 3_600_000 and s["warm_n"] >= 0 for s in samples)
            links[route][tag] = samples
    assert seen | {"desktop"} == stamp["fixtures"].keys()
    assert digest(args.desktop) == stamp["fixtures"]["desktop"]["proof_sha256"]
    desktop = json.loads(args.desktop.read_bytes())
    assert desktop["exe_sha256"] == stamp["exe_sha256"]
    return links, desktop["normal_first_ms"]


def main():
    if not __debug__:
        raise SystemExit("请启用 Python 断言")
    cli = argparse.ArgumentParser()
    cli.add_argument("--ranked", type=Path, required=True)
    cli.add_argument("--desktop", type=Path, required=True)
    cli.add_argument("--report", type=Path, required=True)
    cli.add_argument("--proof", nargs="+", required=True)
    args = cli.parse_args()
    coverage = args.report / "http-coverage.csv"
    stamp = json.loads((args.report / "http-evidence.json").read_bytes())
    assert stamp["matrix_sha256"] == digest(coverage)
    detail = read_table(coverage)
    ranking = read_table(args.ranked)
    assert len(detail) == 402 and len(ranking) == 403
    assert ranking.keys() - detail.keys() == {stamp["extra"]}
    links, desktop = inputs(args, stamp, ranking.keys())
    stats = Counter()
    buffer = io.StringIO()
    writer = csv.writer(buffer, lineterminator="\n")
    writer.writerow(["方法", "模板", "分组", "服务形态", "主差分样本", "验收证据", "权限或环境边界",
                     "专项2xx", "专项4xx", "专项5xx", "专项快照", "原生专项首次成功实例数",
                     "原生专项首次最小ms", "原生专项首次最大ms", "桌面替身回环首次ms",
                     "专项服务耗时明细JSON_非同口径不排名"])
    for key, route in ranking.items():
        spec = detail.get(key)
        case = links.get(key, {})
        flat = [item for group in case.values() for item in group]
        first = [v["first_ms"] for v in flat]
        if spec:
            assert int(spec["主矩阵一致成功场景"]) == int(route["一致成功场景"] or 0)
            assert int(spec["主矩阵一致4xx场景"]) == int(route["一致4xx场景"] or 0)
            sample = spec["验证结论"]
            bounds = spec["限定范围或缺口"]
            counts = [int(spec[k]) for k in ("专项2xx次数", "专项4xx次数", "专项5xx次数", "专项快照次数")]
            if sample == "含专项成功":
                assert first or key in desktop, key
        else:
            sample = "扩展另测"
            bounds = "双端元数据条件更新；不混入原 402 接口模板"
            counts = [""] * 4
        stats[sample] += 1
        writer.writerow([route["方法"], route["模板"], route["分组"], route["服务形态"],
                         route["矩阵覆盖"], sample, bounds, *counts,
                         len(first), min(first, default=""), max(first, default=""), desktop.get(key, ""),
                         json.dumps(case, separators=(",", ":"), sort_keys=True) if case else ""])
    out = args.report / "supplement.csv"
    with out.open("x", encoding="utf-8-sig", newline="") as stream:
        stream.write(buffer.getvalue())
    print(dict(stats), digest(out))


if __name__ == "__main__":
    main()

