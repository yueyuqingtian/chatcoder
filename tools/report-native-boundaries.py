"""HTTP 迁移余项审计。只读覆盖表和 Python 装饰器 AST，不启动服务或第三方集成。"""

import argparse
import ast
import csv
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
SOURCES = ROOT / "server/app/gateway/routers"
GROUPS = {
    "local_tasks": (
        "B",
        "受管后台任务",
        "工具宿主拥有的会话任务、归属、列表和退出回执。原生没有对应任务源。",
        "默认服务用内存替身测过列表与停止；不能替代原生任务的真实创建和退出。",
    ),
    "local_view": (
        "B",
        "宿主只读面板",
        "在原工作台内存中的会话状态。没有可复用的原生来源，不另建调试或传输通道。",
        "需要同一宿主的有效与已结束状态对照。不能把未连接的空回执当作在线正例。",
    ),
    "debug": (
        "C",
        "调试器与工具宿主",
        "原调试器进程及受管运行态。需要受控专用环境，不新增执行、附加或探测能力。",
        "保留原服务；现有注册及选路测试不构成实际工具验证。",
    ),
    "provider": (
        "C",
        "供应商账号与服务",
        "供应商专用适配及外部服务。依赖合法授权的独立测试环境；不移植身份或规避行为。",
        "保留原服务；未连接真实账号，未把本地模拟登录视为已验证。",
    ),
    "credential": (
        "C",
        "凭据保管与展示",
        "现有保管器及用户明确授权。涉及敏感数据，不能按普通数据库条目迁移。",
        "保留原服务；不读取或导出用户凭据，不以空记录替代业务正例。",
    ),
    "account": (
        "C",
        "协作账号与切换",
        "原账号宿主及授权状态，部分操作还依赖正在执行的协作房间。",
        "保留原服务；无真实账号写入或刷新。只读协作卡片验证不代表账号能力。",
    ),
    "db": (
        "C",
        "数据库连接验证",
        "仅支持既有外部数据库类型；无支持本机 SQLite 的同等测试入口。",
        "保留原服务；无记录 404 不是与外部数据库连接成功。",
    ),
}


def category(path):
    if path.startswith("/api/sessions/") and "/bg-processes" in path:
        return "local_tasks"
    if path in {"/api/debug/breakpoints", "/api/debug/java/status", "/api/debug/web/status"}:
        return "local_view"
    if path.startswith("/api/debug/"):
        return "debug"
    if path.startswith("/api/collaboration/"):
        return "account"
    if path.startswith("/api/credentials/") or path.endswith("/credentials"):
        return "credential"
    if path.startswith("/api/providers/"):
        return "provider"
    if path == "/api/db/connections/{conn_id}/test":
        return "db"
    raise ValueError("有新余项，需逐项复核，不自动归类：" + path)


def declared():
    functions = {}
    for p in sorted(SOURCES.glob("*.py")):
        tree = ast.parse(p.read_text("utf-8-sig"))
        prefixes = {}
        for node in tree.body:
            if not isinstance(node, ast.Assign) or not isinstance(node.value, ast.Call):
                continue
            for name in node.targets:
                if isinstance(name, ast.Name):
                    for option in node.value.keywords:
                        if option.arg == "prefix" and isinstance(option.value, ast.Constant):
                            prefixes[name.id] = option.value.value
        for node in tree.body:
            if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
                continue
            for call in node.decorator_list:
                if not isinstance(call, ast.Call) or not isinstance(call.func, ast.Attribute):
                    continue
                obj = call.func.value
                if (
                    not isinstance(obj, ast.Name)
                    or not call.args
                    or not isinstance(call.args[0], ast.Constant)
                ):
                    continue
                if not isinstance(call.args[0].value, str):
                    continue
                path = "/api" + prefixes.get(obj.id, "") + call.args[0].value
                key = (call.func.attr.upper(), path)
                functions.setdefault(key, []).append(f"{p.name}:{call.lineno} {node.name}")
    return functions


def collect(coverage):
    with coverage.open(encoding="utf-8-sig", newline="") as file:
        records = list(csv.DictReader(file))
    if len(records) != 402 or len({(r["方法"], r["模板"]) for r in records}) != 402:
        raise ValueError("需要原始 402 项 HTTP 清单")
    funcs = declared()
    result = []
    for record in records:
        if record["验证结论"] != "候选未接入":
            continue
        method, path = record["方法"], record["模板"]
        if record["服务形态"] != "原服务专属":
            raise ValueError("服务归属变化，请复核：" + path)
        entries = funcs.get((method, path), [])
        if len(entries) != 1:
            raise ValueError(f"未能唯一定位：{method} {path} {entries}")
        tier, group, dependency, next_step = GROUPS[category(path)]
        result.append(
            [
                method,
                path,
                entries[0],
                tier,
                group,
                record["默认服务独立空库实测"],
                dependency,
                next_step,
                "否",
            ]
        )
    return result


if __name__ == "__main__":
    cli = argparse.ArgumentParser()
    cli.add_argument("coverage", type=Path)
    args = cli.parse_args()
    rows = collect(args.coverage)
    writer = csv.writer(sys.stdout, lineterminator="\n")
    writer.writerow(
        [
            "方法",
            "模板",
            "默认入口（routers/）",
            "分层",
            "责任域",
            "原始空库凭单",
            "仍需的宿主或依赖",
            "验收边界",
            "本轮新增原生",
        ]
    )
    writer.writerows(rows)
