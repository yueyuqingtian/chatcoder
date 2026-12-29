"""合成面板读取：本地 Git 只提取原查询函数，不运行服务、代理或工作流。"""
import argparse
import ast
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
CASE = TOOLS / "backend-qa/python_card_case.py"
PROGRESS_CASE = TOOLS / "backend-qa/python_workflow_progress.py"
PROGRESS_ORIGINALS = {
    "load_program": "e952f86c25bdba20cd1e64ff0ef5eb55070404506fe350e9ea3d36d44326ffbb",
    "list_pending_gates": "46a53829775c3c799315f8e5008f05114a3576b2ef387d547ffb289b5b745213",
    "_progress_by_program": "d239c0cfa89517c6472b5f3d0c8c0c590b5d7e07308fbb2c59f1dd3cced42b61",
    "list_programs": "a31be8ee99d6edba2781371cb6b39519ced4027d8ee9432f8f62c8d4ae7d698d",
    "list_paused_workflows": "321a1ce8dbb77e76ad77893f90258ab88c8b9892c338a6ffe5229d6b67458a6d",
}
ENDPOINT = "list_session_subagents"
ORIGINAL = "c006b6acb5257e5b93ae41863018522c0b8cb9567f1f417d7c930e5025e9d5fc"
BRIEF_ORIGINALS = {
    "_text_list": "8df21aa4b562ec2c2eeffc8daa6e1de144f4d3f1224250e07bb92067b6f102a4",
    "_node_detail": "e5b2dde4acbdcd2adbeb80e46434176f84a63ed2302eb8dcc255004a1b105c95",
    "node_briefs": "d84b0e82ef83ce552c6e732445d689817597c58f002084a9563a6dbbd4af3dea",
}


def extract(source, name=ENDPOINT):
    node = next(n for n in ast.parse(source).body
                if isinstance(n, (ast.AsyncFunctionDef, ast.FunctionDef)) and n.name == name)
    lines = source.splitlines()
    return "\n".join(lines[node.lineno - 1:node.end_lineno])


def inject_baseline(server, env, workflow, progress):
    # 只还原被测函数；避免整份旧模块的导入和无关处理器漂移。
    reference = "orchestration/workflow/store.py" if workflow or progress else "gateway/routers/turns.py"
    if progress:
        target, originals = "orchestration/workflow/store_view.py", PROGRESS_ORIGINALS
    elif workflow:
        target, originals = "orchestration/workflow/store_nodes.py", BRIEF_ORIGINALS
    else:
        target, originals = "gateway/routers/turn_history.py", {ENDPOINT: ORIGINAL}
    old = subprocess.check_output(
        ["git", "--no-optional-locks", "--no-lazy-fetch", "show",
         COMMON["BASE"] + ":server/app/" + reference],
        cwd=Path.cwd(), env=env, timeout=30,
    ).decode("utf-8-sig")
    path = server / "app" / target
    source = path.read_text(encoding="utf8")
    for name, digest in originals.items():
        body = extract(old, name)
        assert hashlib.sha256(body.encode()).hexdigest() == digest
        current = extract(source, name)
        assert source.count(current) == 1
        source = source.replace(current, body)
        assert extract(source, name) == body
    if not workflow and not progress:
        source = source.replace("from app.services import message_history\n",
                                "from app.services import message_history, session_service\n")
    path.write_text(source, encoding="utf8")


def inject_reuse(server, baseline):
    # 原有工作流窄字段查询仍保留，只复原连接复用前的两个函数。
    for module, name, digest in (
        ("gateway/routers/turn_history.py", ENDPOINT,
         "60d5babe9939f11c6681f95cbea6b2dad96d84c59f7dfcd114c27e031402415e"),
        ("orchestration/workflow/store_nodes.py", "node_briefs",
         "ccc5f890d3af014e68293ff26767225e9d9b4a866119208dd1d06770fada6a04"),
    ):
        path = Path("app") / module
        old = extract((baseline / "server" / path).read_text(encoding="utf8"), name)
        if hashlib.sha256(old.encode()).hexdigest() != digest:
            raise ValueError("节点简报复用前基线不匹配")
        source = (server / path).read_text(encoding="utf8")
        current = extract(source, name)
        assert source.count(current) == 1
        (server / path).write_text(source.replace(current, old), encoding="utf8")


def trial(root, version, position, rounds, workflow, progress, reuse=None):
    lane = root / f"{position}-{version}"
    COMMON["source"](lane, False)
    server = lane / "server"
    assert not (server / ".env").exists()
    env = COMMON["isolated_env"](lane)
    env.update(WORKSPACE_ROOT=str(lane / "workspace"), GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
               GIT_TERMINAL_PROMPT="0", GIT_CONFIG_NOSYSTEM="1", GIT_OPTIONAL_LOCKS="0",
               HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
               NO_PROXY="localhost,127.0.0.1", GIT_ATTR_NOSYSTEM="1")
    for name in ("profile", "local", "roaming", "uploads", "workspace"):
        (lane / name).mkdir()
    if version == "A":
        if reuse:
            inject_reuse(server, reuse)
        else:
            inject_baseline(server, env, workflow, progress)
        if workflow:
            # 旧节点简报尚不接受请求会话；仅基线退回单参数调用。
            route = server / "app/gateway/routers/turn_history.py"
            text = route.read_text(encoding="utf8")
            route.write_text(text.replace("node_briefs(node_ids, session=db)", "node_briefs(node_ids)"),
                             encoding="utf8")
    case = PROGRESS_CASE if progress else CASE
    proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-u", str(case),
                           version, str(position), str(rounds), *(["reuse"] if reuse else ["workflow"] if workflow else [])], cwd=server, env=env,
                          stdin=subprocess.DEVNULL, capture_output=True, timeout=600,
                          creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0))
    if proc.returncode:
        error = proc.stderr.decode("utf8", "replace").replace(str(root), "<synthetic>")
        print(error[-1800:], file=sys.stderr)
        raise RuntimeError(f"trial {position} failed")
    lines = [s for s in proc.stdout.decode("utf8").splitlines() if s.startswith("RESULT=")]
    assert len(lines) == 1
    return json.loads(lines[0].split("=", 1)[1])


def main():
    if not __debug__:
        raise SystemExit("需启用断言")
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, default=20, choices=range(1, 201))
    parser.add_argument("--quick", action="store_true")
    cases = parser.add_mutually_exclusive_group()
    cases.add_argument("--workflow", action="store_true", help="保留当前成员查询，仅对照工作流节点简报")
    cases.add_argument("--reuse-baseline", type=Path, help="仅比较工作流卡片请求会话复用")
    cases.add_argument("--progress", action="store_true", help="对照会话工作流列表和新回合暂停进度")
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-panel-") as folder:
        root = Path(folder).resolve()
        results = []
        for i, version in enumerate("AB" if args.quick else "ABBA"):
            data = trial(root, version, i, args.rounds, args.workflow, args.progress, args.reuse_baseline)
            if results:
                assert results[0]["contract"] == data["contract"]
            results.append(data)
            print("trial", i, version, data["timing"], flush=True)
        print("CARDS_JSON=" + json.dumps(results))


if __name__ == "__main__":
    main()
