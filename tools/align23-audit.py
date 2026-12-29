"""从当前工作树生成静态对照清单。不导入业务模块、不打开用户资料或使用网络。"""
import argparse
import ast
import csv
import hashlib
import json
import re
from pathlib import Path


ROOT = Path(__file__).resolve().parents[1]
MASTER = ROOT / "docs/native-master"


def read(file):
    return (ROOT / file).read_text(encoding="utf-8-sig")


def where(file, node):
    return f"{file.relative_to(ROOT).as_posix()}#L{node.lineno}"


def routes():
    main = ast.parse(read("server/app/main.py"))
    names = {a.asname or a.name: a.name for stmt in main.body if isinstance(stmt, ast.ImportFrom)
             and stmt.module == "app.gateway.routers" for a in stmt.names}
    mounted = set()
    out = {}

    def add(method, path, file, node):
        key = method.upper() + " " + path.replace(":path}", "}")
        if key in out:
            raise ValueError(f"重复注册 {key}")
        out[key] = where(file, node)

    for call in (n for n in ast.walk(main) if isinstance(n, ast.Call)):
        name = ast.unparse(call.func)
        if name == "app.get" and ast.literal_eval(call.args[0]) == "/api/health":
            add("GET", "/api/health", ROOT / "server/app/main.py", call)
        if name in ("app.include_router", "include_api"):
            arg = call.args[1 if name == "include_api" else 0]
            if isinstance(arg, ast.Attribute):
                mounted.add((names[arg.value.id], arg.attr))
    source = ROOT / "server/app/gateway"
    # 上传模块还挂载预览子路由，不能把目录下未挂载的知识库等模块一并算入。
    for module, router in list(mounted):
        tree = ast.parse(read(source / "routers" / (module + ".py")))
        nested = {a.asname or a.name: (stmt.module.rsplit(".", 1)[1], a.name) for stmt in tree.body
                  if isinstance(stmt, ast.ImportFrom) and (stmt.module or "").startswith("app.gateway.routers.")
                  for a in stmt.names}
        for item in ast.walk(tree):
            if isinstance(item, ast.Call) and ast.unparse(item.func) == router + ".include_router":
                mounted.add(nested[ast.unparse(item.args[0])])
    for module, router in sorted(mounted):
        file = source / "routers" / (module + ".py")
        tree = ast.parse(read(file))
        prefix = None
        for item in tree.body:
            if isinstance(item, ast.Assign) and ast.unparse(item.targets[0]) == router and isinstance(item.value, ast.Call):
                prefix = next((ast.literal_eval(k.value) for k in item.value.keywords if k.arg == "prefix"), "")
            if isinstance(item, (ast.FunctionDef, ast.AsyncFunctionDef)):
                for dec in item.decorator_list:
                    if isinstance(dec, ast.Call) and isinstance(dec.func, ast.Attribute) and ast.unparse(dec.func.value) == router:
                        assert prefix is not None, file
                        add(dec.func.attr, "/api" + prefix + ast.literal_eval(dec.args[0]), file, item)
        if module == "turns":
            for part in ("turn_history", "turn_activity"):
                file = source / "routers" / (part + ".py")
                tree = ast.parse(read(file))
                register = next(n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "register")
                for call in (n for n in ast.walk(register) if isinstance(n, ast.Call)):
                    if isinstance(call.func, ast.Attribute) and ast.unparse(call.func.value) == "router":
                        add(call.func.attr, "/api" + prefix + ast.literal_eval(call.args[0]), file, call)
    file = source / "ws.py"
    for call in ast.walk(ast.parse(read(file))):
        if isinstance(call, ast.Call) and ast.unparse(call.func) == "ws_router.websocket":
            add("WS", ast.literal_eval(call.args[0]), file, call)
    return out


def tools():
    classes, groups, registry = {}, {}, None
    for file in sorted((ROOT / "server/app/orchestration/tools").glob("*.py")):
        for item in ast.parse(read(file)).body:
            if isinstance(item, ast.ClassDef):
                for prop in item.body:
                    if isinstance(prop, (ast.Assign, ast.AnnAssign)) and isinstance(prop.value, ast.Constant):
                        target = prop.targets[0] if isinstance(prop, ast.Assign) else prop.target
                        if ast.unparse(target) == "name":
                            classes[item.name] = (prop.value.value, where(file, prop))
            if isinstance(item, ast.Assign) and isinstance(item.value, ast.Tuple):
                groups[ast.unparse(item.targets[0])] = [ast.unparse(x) for x in item.value.elts]
            if isinstance(item, ast.FunctionDef) and item.name == "_build_default_registry":
                registry = next(n.iter for n in item.body if isinstance(n, ast.For))
    return dict(classes[key] for item in registry.elts
                for key in (groups[item.value.id] if isinstance(item, ast.Starred) else [item.id]))


def fingerprint(files):
    hashed = hashlib.sha256()
    for file in files:
        hashed.update(file.relative_to(ROOT).as_posix().encode() + b"\0")
        hashed.update(hashlib.sha256(file.read_bytes()).digest())
    return {"文件数": len(files), "SHA256": hashed.hexdigest()}


def evidence(files, fields):
    found = {k: [] for k in fields}
    keys = re.compile(r"\b(?:" + "|".join(map(re.escape, fields)) + r")\b")
    for file in files:
        if "test" in file.stem or file.suffix not in (".rs", ".ts", ".vue", ".cjs"):
            continue
        for i, line in enumerate(read(file).splitlines(), 1):
            if line.strip().startswith(("//", "*")):
                continue
            for key in set(keys.findall(line)):
                refs = found[key]
                if len(refs) < 3:
                    refs.append(f"{file.relative_to(ROOT).as_posix()}#L{i}")
    return found


def snapshot():
    sources = {}
    for folder, extensions in [
        ("client/src", ".ts .tsx .css"), ("server/app", ".py"), ("frontend/src", ".ts .vue .css"),
        ("server-rs", ".rs .toml .lock .sql .tsv .json"), ("electron", ".cjs"),
    ]:
        allowed = extensions.split()
        base = ROOT / folder
        files = []
        for parent, dirs, names in base.walk():
            dirs[:] = [d for d in dirs if d not in ("target", "node_modules", "build", ".git", "__pycache__") and not d.startswith("target-")]
            files.extend(parent / name for name in names if Path(name).suffix in allowed)
        sources[folder] = sorted(files)
    http = routes()
    reference = [" ".join(s.split("\t")[:2]) for s in read("server-rs/contracts.tsv").splitlines()[1:]]
    retired = [k for k in reference if " /api/debug/" in k]
    required = (set(reference) - set(retired)) | {"PATCH /api/exec-policy/{rule_id}"}
    if set(http) != required:
        raise ValueError(f"请核对老版挂载与保留基准的差异 {sorted(set(http) ^ required)}")
    registry = tools()
    fields = json.loads(read("server-rs/assets/settings-schema.json"))["types"]
    history = {r["method"] + " " + r["template"]: r for r in
               csv.DictReader(read(MASTER / "V2-CONTRACT-MATRIX.csv").splitlines()) if r["layer"] == "旧有效 HTTP"}
    assert (len(http), len(registry), len(fields), len(retired)) == (373, 65, 81, 34)
    rust = evidence(sources["server-rs"], list(registry) + list(fields))
    host = evidence(sources["electron"], fields)
    vue = evidence(sources["frontend/src"], fields)
    inventory = {}
    for prefix, labels in {
        "W": "首页 标题栏 输入框 消息流 协作 市场与微应用 设置 独立窗口 右侧工作台",
        "S": "通用 外观 桌面宠物 模型管理 关于 桌面操控 记忆 扩展管理 子代理 工作流 协作 用户规则 Hook 执行策略 定时任务 用量统计 索引库 工作树 诊断 归档 Playground",
        "R": "任务概览 浏览器 终端 文件 工作流 侧对话 Git 子代理 微应用",
        "QA-": "项目与模型 老库升级 账号迁入 20轮工具调用 2000条历史 压缩恢复 文档图片 多题附件 跨项目归档引用 技能与扩展 轮中排队 计划反馈 持续目标 多文件编辑 文件会话回滚 手改冲突 多凭据重试 子代理并发 子代理改动 工作流返工 工作树隔离 多仓库工作树 协作接力 切号续接 定时与重启 自动化确认 Hook与权限 浏览器标注 MCP数据库 异常退出 断线重连 窗口宠物 设置生效 四路并发 升级回退",
    }.items():
        for i, label in enumerate(labels.split(), 1):
            inventory[f"{prefix}{i:02}"] = label
    return {
        "口径": "对照当前工作树。下列位置仅供定位，注册、静态命中和历史状态码均不能证明业务通过。隔离测试及未完成项另见实施记录。",
        "版本": json.loads(read("package.json"))["version"],
        "源码": {name: fingerprint(files) for name, files in sources.items()},
        "保留接口": {k: {"老版入口": http[k], "历史证据": history.get(k, {}).get("b2z_class", "另行核对"),
                          "历史状态码": history.get(k, {}).get("v2_status", "")} for k in sorted(http)},
        "退役接口": sorted(retired),
        "固定工具": {key: {"老版声明": anchor, "Rust候选": rust[key]} for key, anchor in registry.items()},
        "其他工具范围": ["动态 MCP", "子代理派发与汇报", "工作流节点与控制", "协作成员", "数据库 MCP"],
        "全局配置": {key: {"类型": kind, "Vue候选": vue[key], "Rust候选": rust[key], "宿主候选": host[key]} for key, kind in fields.items()},
        "待逐项验收": inventory,
    }


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--write", action="store_true", help="显式更新静态基准")
    data = snapshot()
    target = MASTER / "08-ALIGN23-MATRIX.json"
    if parser.parse_args().write:
        target.write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    elif data != json.loads(read(target)):
        raise SystemExit("工作树或历史基准已变化，请重新核对证据")
    print("HTTP 369 / WS 4 / 固定工具 65 / 全局配置 81 / 页面及场景", len(data["待逐项验收"]))


if __name__ == "__main__":
    main()
