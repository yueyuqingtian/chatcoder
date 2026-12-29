"""离线对照；只输出方法和路径模板，不写查询值、响应正文、磁盘路径及会话内容。"""
import csv
import io
import json
from collections import Counter
from pathlib import Path
import subprocess

BASE = Path(__file__).resolve().parents[2]
CONTRACT = BASE / "server-rs" / "contracts.tsv"
with CONTRACT.open(encoding="utf8") as f:
    routes = list(csv.DictReader(f, delimiter="\t"))
assert len(routes) == 406
parts = sorted(((row["method"], row["path"], row["path"].split("/")) for row in routes),
               key=lambda item: item[1].count("{"))


def template(method, path):
    actual = ("/api/" + path.split("?", 1)[0]).split("/")
    for verb, pattern, rule in parts:
        if method != verb or len(actual) != len(rule):
            continue
        if all(a == b or (a.startswith("{") and a.endswith("}") and b)
               for a, b in zip(rule, actual)):
            return pattern
    raise AssertionError("合成请求不属于当前契约：" + method)


def note(trace, key, method, path, response, elapsed, snapshot=False):
    warm = sorted(elapsed[1:])
    count = len(warm)
    trace[key] = dict(method=method, template=template(method, path), status=response.status_code,
                      first=elapsed[0], n=count, bytes=len(response.content),
                      p50=warm[(count - 1) // 2] if count else None,
                      p95=warm[(95 * count - 1) // 100] if count else None,
                      snapshot=snapshot)


def report(exe, folder, py, rs, mismatches):
    assert py.keys() == rs.keys()
    registry = json.loads(subprocess.check_output([exe, "--routes"], encoding="utf8"))
    active = {(row["method"], row["path"]) for row in registry["routes"]}
    assert active <= {(row["method"], row["path"]) for row in routes}
    assert len(active) == registry["registered"]
    assert registry["extensions"] == [{"method":"PATCH", "path":"/api/exec-policy/{rule_id}"}]
    groups = {}
    for key, sample in py.items():
        pair = (sample["method"], sample["template"])
        assert pair == (rs[key]["method"], rs[key]["template"])
        groups.setdefault(pair, []).append(key)
    matrix = []
    for row in routes:
        pair = (row["method"], row["path"])
        keys = groups.get(pair, [])
        ok = [k for k in keys if k not in mismatches and
              200 <= py[k]["status"] < 300 and py[k]["status"] == rs[k]["status"]]
        errors = [k for k in keys if k not in mismatches and
                  400 <= py[k]["status"] < 500 and py[k]["status"] == rs[k]["status"]]
        regressions = [k for k in keys if k in mismatches or max(py[k]["status"], rs[k]["status"]) >= 500]
        if pair not in active:
            state = "未注册"
        elif regressions:
            state = "差分未通过"
        elif ok:
            state = "含成功样本"
        elif errors:
            state = "仅错误样本"
        elif pair[0] == "WS":
            state = "另测握手及事件"
        else:
            state = "本差分未覆盖"
        direct = [k for k in ok if not py[k]["snapshot"]]
        # 同一路由有多个场景时，按两端均有的最多热样本数，再取最早场景。避免择优。
        candidate = max(direct, key=lambda k: min(py[k]["n"], rs[k]["n"]), default=None)
        perf = []
        for lane in [py, rs]:
            s = lane.get(candidate, {})
            perf.extend(s.get(k, "") for k in ("first", "n", "p50", "p95", "bytes"))
        matrix.append([*pair, row["group"], state, len(ok), len(errors), len(regressions),
                       len(ok) - len(direct), *perf])
    # 先按可比的完整热读 p95，单次请求和短样本分开排；未测绝不填 0ms。
    def order(row):
        if row[14] and row[14] >= 20:
            return (0, -row[16])
        if row[14]:
            return (1, -row[16])
        return (2, -row[13]) if row[13] != "" else (3, row[2])
    matrix.sort(key=order)
    target = io.StringIO()
    writer = csv.writer(target, lineterminator="\n")
    header = ["方法", "模板", "分组", "状态", "一致成功场景", "一致4xx场景", "异常场景", "含快照样本"]
    for runtime in ("Python", "Rust"):
        header.extend(runtime + label for label in ("首次ms", "热次数", "热P50ms", "热P95ms", "响应字节"))
    writer.writerow(header)
    writer.writerows(matrix)
    csv_data = target.getvalue()
    (folder / "native-operations.csv").write_text(csv_data, encoding="utf-8-sig", newline="")
    print("契约覆盖：", dict(Counter(row[3] for row in matrix)), "20热轮以上：",
          sum(1 for row in matrix if row[14] and row[14] >= 20))
