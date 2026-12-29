"""核对默认 API 的契约与路由分发。只选路，不调用处理器、依赖注入、数据库或外部服务。

--rounds 20 测的是网关首次选中路由组的本机时间（微秒），不是业务耗时，不能计入 HTTP 成功数。
输出不包含示例值、默认值、请求正文、凭据、动态路径或本机资源信息。
"""
import argparse
from collections import Counter
import csv
from hashlib import sha256
import json
from math import ceil
import os
from pathlib import Path
import re
import runpy
import subprocess
import sys
import tempfile
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
EXTRA = ("PATCH", "/api/exec-policy/{rule_id}")
PLACEHOLDER = re.compile(r"{([^:{}]+)(?::[^{}]+)?}")
VERBS = {"get", "post", "put", "patch", "delete"}


def digest(item) -> str:
    return sha256(json.dumps(item, sort_keys=True, separators=(",", ":")).encode("utf8")).hexdigest()


def contract_shape(spec, op):
    """所有本地模型引用都要能解析，包括环形引用。只保留结构摘要。"""
    pending = [op]
    linked = {}
    while pending:
        item = pending.pop()
        if isinstance(item, list):
            pending.extend(item)
        elif isinstance(item, dict):
            ref = item.get("$ref")
            if ref and ref not in linked:
                assert ref.startswith("#/components/"), "非本地模型引用"
                target = spec
                for part in ref[2:].split("/"):
                    target = target[part.replace("~1", "/").replace("~0", "~")]
                linked[ref] = target
                pending.append(target)
            pending.extend(item.values())
    return len(linked), digest([op, linked])


def contracts():
    with (TOOLS.parent / "server-rs/contracts.tsv").open(encoding="utf8") as stream:
        rows = list(csv.DictReader(stream, delimiter="\t"))
    keys = {(row["method"], row["path"]) for row in rows}
    assert len(keys) == len(rows) == 406 and EXTRA not in keys
    return keys | {EXTRA}


def check_fixture():
    root = Path.cwd().resolve().parent
    assert root.name.startswith("chatcoder-synthetic-contracts-")
    assert Path.home() == root / "profile"
    assert Path(os.environ["CHATCODER_USER_CONFIG"]) == root / "preferences.json"
    assert Path(os.environ["WORKSPACE_ROOT"]) == root / "workspace"
    assert not (Path.cwd() / ".env").exists()
    assert os.environ["DATABASE_URL"] == "sqlite+aiosqlite:///./qa_bench.db"

    def offline(action, args):
        if action in {"subprocess.Popen", "os.system", "socket.connect", "socket.bind", "socket.getaddrinfo"}:
            raise RuntimeError("此项只允许契约检查")

    sys.addaudithook(offline)


def sample(method, template):
    path = PLACEHOLDER.sub("1", template)
    return {
        "type": "websocket" if method == "WS" else "http",
        "method": method, "root_path": "", "path": path, "headers": [],
        "query_string": b"", "scheme": "ws" if method == "WS" else "http",
    }


def leaf_for(route, scope, full):
    # 支持平铺 APIRoute 和新版 FastAPI 的分组路由；只调用同步的 matches。
    candidates = getattr(route, "effective_candidates", None)
    if candidates is None:
        return route
    for child in candidates():
        branch = getattr(child, "effective_candidates", None)
        if branch is not None:
            if child.matches(scope)[0] is full:
                return leaf_for(child, scope, full)
        elif child.matches(scope)[0] is full:
            return child
    raise AssertionError("路由组已命中，但未找到子路由")


def select(routes, original, full):
    scope = dict(original)
    for index, route in enumerate(routes, 1):
        if route.matches(scope)[0] is full:
            return index, route
    raise AssertionError("未命中注册的路由")


def describe(spec, key, selected, full):
    method, path = key
    group_index, group = selected
    scope = sample(method, path)
    leaf = leaf_for(group, scope, full)
    target = getattr(leaf, "starlette_route", None) or leaf
    template = getattr(target, "path_format", None) or getattr(target, "path", "")
    assert template == path, (key, template)
    result = leaf.matches(scope)
    assert result[0] is full
    names = set(PLACEHOLDER.findall(path))
    assert set(result[1].get("path_params", {})) == names
    out = {"method": method, "path": path, "group_index": group_index, "path_fields": len(names)}
    if method == "WS":
        return out
    operation = spec["paths"][path][method.lower()]
    params = operation.get("parameters", [])
    path_args = {p["name"] for p in params if p["in"] == "path" and p.get("required")}
    assert path_args == names, (key, path_args)
    assert len({(p["in"], p["name"]) for p in params}) == len(params)
    assert operation["operationId"]
    assert any(code.startswith("2") for code in operation["responses"]), key
    body = operation.get("requestBody", {})
    if body:
        assert body["content"]
    count, fingerprint = contract_shape(spec, operation)
    out.update(query_fields=sum(p["in"] == "query" for p in params),
               body="required" if body.get("required") else ("optional" if body else "none"),
               models=count, codes=sorted(operation["responses"]), schema_sha256=fingerprint)
    return out


def run_case(rounds):
    check_fixture()
    import fastapi
    from starlette.routing import Match
    from app.main import app

    spec = app.openapi()
    keys = contracts()
    http = {(method.upper(), path) for path, item in spec["paths"].items()
            if path.startswith("/api/") for method in item if method in VERBS}
    assert http == {k for k in keys if k[0] != "WS"}
    routes = tuple(app.routes)
    full = Match.FULL
    results = []
    for key in sorted(keys):
        scope = sample(*key)
        selected = select(routes, scope, full)
        row = describe(spec, key, selected, full)
        if rounds:
            values = []
            for _ in range(rounds):
                started = perf_counter_ns()
                i, route = select(routes, scope, full)
                values.append(perf_counter_ns() - started)
                assert i == selected[0] and route is selected[1]
            values.sort()
            row.update(route_p50_us=round(values[ceil(rounds * .50) - 1] / 1000, 3),
                       route_p95_us=round(values[ceil(rounds * .95) - 1] / 1000, 3))
        results.append(row)
    assert not Path("qa_bench.db").exists()
    data = {"fastapi": fastapi.__version__, "methods": len(http), "ws": len(keys)-len(http),
            "groups": len(routes), "openapi_sha256": digest(spec), "rounds": rounds,
            "handlers_executed": 0, "rows": results}
    print("CONTRACTS " + json.dumps(data, separators=(",", ":")), flush=True)


def inspect_case(rounds):
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-contracts-") as folder:
        root = Path(folder).resolve()
        common["source"](root, False)
        for name in ("profile", "workspace", "uploads", "roaming", "local"):
            (root / name).mkdir()
        env = common["isolated_env"](root)
        env.update(CHATCODER_USER_CONFIG=str(root / "preferences.json"),
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
        proc = subprocess.run(
            [sys.executable, "-B", "-X", "utf8", "-u", str(Path(__file__).resolve()),
             "--case", "--rounds", str(rounds)],
            cwd=root / "server", env=env, capture_output=True, stdin=subprocess.DEVNULL,
            timeout=240, creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
        )
        if proc.returncode:
            print(proc.stderr.decode("utf8", "replace")[-1300:].replace(str(root), "<fixture>"))
            raise AssertionError("默认契约未通过")
        return next(json.loads(line[10:]) for line in proc.stdout.splitlines() if line.startswith(b"CONTRACTS "))


def write_route_csv(path: Path, data: dict):
    """按模板归档，保留 WS 的空字段，不将选路时间误作业务请求时间。"""
    assert len(data["rows"]) == 407 and data["handlers_executed"] == 0
    with path.open("x", encoding="utf-8-sig", newline="") as stream:
        writer = csv.writer(stream, lineterminator="\n")
        writer.writerow([
            "服务形态", "方法", "模板", "分组序号", "路径参数数", "查询参数数", "请求体要求",
            "关联模型数", "声明响应码", "网关选路P50微秒", "网关选路P95微秒", "契约SHA256",
        ])
        for r in data["rows"]:
            writer.writerow([
                r["scope"], r["method"], r["path"], r["group_index"], r["path_fields"],
                r.get("query_fields"), r.get("body"), r.get("models"), "/".join(r.get("codes", [])),
                r.get("route_p50_us"), r.get("route_p95_us"), r.get("schema_sha256"),
            ])


def main():
    if not __debug__:
        raise SystemExit("需启用断言")
    cli = argparse.ArgumentParser()
    cli.add_argument("--case", action="store_true")
    cli.add_argument("--rounds", type=int, default=20, choices=(0, 20, 30, 50))
    cli.add_argument("--coverage", type=Path)
    cli.add_argument("--output", type=Path)
    cli.add_argument("--csv", type=Path, help="可选，仅输出逐项路由契约和选路时间")
    args = cli.parse_args()
    if args.case:
        run_case(args.rounds)
        return
    if not args.coverage:
        cli.error("指定对应锁版的 --coverage, 如 docs/refactor-handoffs/backend/105-http-coverage.csv")
    with args.coverage.open(encoding="utf-8-sig") as f:
        coverage = list(csv.DictReader(f))
    roles = {(r["方法"], r["模板"]): r["服务形态"] for r in coverage}
    assert len(roles) == len(coverage) == 402
    assert set(roles) | {EXTRA} == {k for k in contracts() if k[0] != "WS"}
    data = inspect_case(args.rounds)
    data["coverage_sha256"] = sha256(args.coverage.read_bytes()).hexdigest()
    for row in data["rows"]:
        key = (row["method"], row["path"])
        row["scope"] = "WS" if key[0] == "WS" else ("扩展" if key == EXTRA else roles[key])
    data["counts"] = dict(Counter(row["scope"] for row in data["rows"]))
    data["rows"].sort(key=lambda r: (-r.get("route_p95_us", 0), r["method"], r["path"]))
    if args.csv:
        write_route_csv(args.csv, data)
    if args.output:
        with args.output.open("x", encoding="utf8", newline="\n") as stream:
            json.dump(data, stream, ensure_ascii=False, indent=2)
            stream.write("\n")
    print(json.dumps({k: v for k, v in data.items() if k != "rows"}, ensure_ascii=False))


if __name__ == "__main__":
    main()
