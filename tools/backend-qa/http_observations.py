"""合成夹具结束后只保留有真实请求的路由模板、计数与数字耗时，不保留路径值、正文或查询串。"""
import csv
from hashlib import sha256
import json
from math import isfinite
import os
from pathlib import Path
import re
from uuid import uuid4

import httpx


def observe(url, exe, temporary):
    name = os.environ["CHATCODER_QA_PROOF"]
    assert re.fullmatch(r"chatcoder-proof-[0-9a-f]{32}", name)
    root = Path(temporary).resolve() / name
    assert root.is_dir() and not root.is_symlink() and root.resolve() == root
    assert re.fullmatch(r"http://127\.0\.0\.1:\d+", url)
    base = Path(__file__).resolve().parents[2]
    with (base/"server-rs"/"contracts.tsv").open(encoding="utf8") as f:
        known = {row["method"]+" "+row["path"] for row in csv.DictReader(f, delimiter="\t")}
    known.add("PATCH /api/exec-policy/{rule_id}")
    response = httpx.get(url+"/api/diagnostics/performance", trust_env=False, timeout=8)
    output, timings = {}, {}
    for row in response.raise_for_status().json()["http"]:
        # 未在初始清单中的探针、HEAD 和快照请求不当作原契约成功。
        key = row["route"]
        if key not in known:
            continue
        values = [row[field] for field in ("direct_ok", "client_errors", "errors", "snapshot_requests")]
        assert all(type(n) is int and n >= 0 for n in values)
        assert key not in output
        output[key] = values
        # 只用服务内成功、非快照统计。失败与读缓存不算第一次业务响应。
        # 响应大小是本实例该模板最后一次请求；有混杂错误或快照时无法归属故不报。
        if values[0]:
            first, warm = row["first_ok_ms"], row["warm_count"]
            assert type(first) in (int, float) and isfinite(first) and first >= 0
            assert type(warm) is int and 0 <= warm < values[0]
            sample = {"first_ms": first, "warm_n": warm}
            if row["count"] == values[0] and row["bytes_known"] and type(row["bytes"]) is int:
                sample["last_direct_bytes"] = row["bytes"]
            if warm >= 20:
                for metric in ("warm_p50_ms", "warm_p95_ms"):
                    v = row[metric]
                    assert type(v) in (int, float) and isfinite(v) and v >= 0
                    sample[metric] = v
            timings[key] = sample
    # 诊断请求自己在统计结束后才入列；不得把采集器本身算作专测成功。
    with (root/(uuid4().hex+".json")).open("x", encoding="utf8") as out:
        json.dump({"exe":sha256(Path(exe).read_bytes()).hexdigest(),"counts":output,"timings":timings},out)
