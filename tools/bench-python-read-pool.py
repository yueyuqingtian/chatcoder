"""短读池专测。仅运行合成 ASGI、SQLite 与替身，不绑定端口或启动工作流。"""
import argparse
import ast
import hashlib
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
from textwrap import indent

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
CASE = TOOLS / "backend-qa/python_read_pool_case.py"
HISTORY = TOOLS / "backend-qa/python_history_case.py"
CARDS = TOOLS / "backend-qa/python_session_cards.py"
PROFILES = TOOLS / "backend-qa/python_profile_cards.py"
COLLAB = TOOLS / "backend-qa/python_collab_reads.py"


def fragment(text, name):
    for n in ast.parse(text).body:
        key = getattr(n, "name", None)
        if isinstance(n, ast.Assign):
            key = getattr(n.targets[0], "id", None)
        if key == name:
            return "\n".join(text.splitlines()[n.lineno - 1:n.end_lineno])
    raise ValueError(f"不存在的入口 {name}")


def replace(text, name, old, expected):
    """只还原受测定义，按改动前的精确职能源码逐一校验。"""
    assert hashlib.sha256(old.encode()).hexdigest() == expected, name
    now = fragment(text, name)
    assert text.count(now) == 1
    return text.replace(now, old)


def before_cards(src):
    current = fragment(src, "_SHORT_READS").replace(', "project_tree"', "")
    for router in ("profiles", "subagents"):
        current = current.replace(f'    "{router}": frozenset({{"list_profiles"}}),\n', "")
    return current.replace(
        ', "list_tasks",\n                                "list_session_artifacts", "list_audit"', ""
    )


def inject_cards(server, env):
    p = server / "app/persistence/database.py"
    src = p.read_text(encoding="utf-8-sig")
    p.write_text(replace(src, "_SHORT_READS", before_cards(src),
                         "72044f08fa2ee712bf3e72f82160a87ec911d086199416d4ec96e0c603ff9949"), encoding="utf8")
    original = subprocess.check_output(
        ["git", "--no-optional-locks", "--no-lazy-fetch", "show",
         COMMON["BASE"] + ":server/app/gateway/routers/turns.py"],
        cwd=Path.cwd(), env=env, timeout=30,
    ).decode("utf-8-sig")
    p = server / "app/gateway/routers/turn_activity.py"
    src = p.read_text(encoding="utf-8-sig")
    for name, digest in (
        ("list_tasks", "ca6e7d94299f87096b23f6b33280a5a43314433739605ff517fb72af8e5a62f2"),
        ("list_session_artifacts", "08b52d08819247b691478938fdafb29119f9c84c66c43b19d3189c3679524b24"),
        ("list_audit", "9b5fcab0f12bb7d0ee3459b48e691ba50411de880cc165055a001795298d9ec8"),
    ):
        src = replace(src, name, fragment(original, name), digest)
    p.write_text(src, encoding="utf8")


def before_history(src):
    before = before_cards(src).replace(', "list_compactions"', "")
    return before.replace('    "suggestions": frozenset({"get_latest_suggestion"}),\n', "")


def inject_history(server, env):
    """只以本地历史中的原始查询作对照；不载入其他旧业务代码。"""
    p = server / "app/persistence/database.py"
    src = p.read_text(encoding="utf-8-sig")
    p.write_text(replace(src, "_SHORT_READS", before_history(src),
                         "f1feee2b79fa082104999556117185005b36372e065b8705823507e761dbc0e7"), encoding="utf8")

    targets = (
        ("services/compression_service.py", "list_compaction_index",
         "388bb4311d4569b2254e438cf8d53095083425d53cf1704b3440e740724e0e83"),
        ("services/suggestion_service.py", "latest_pending",
         "7a68e262013817bff8a00580edc7d10bb8d9dbe885bec40b3f1a9759e155c90e"),
        ("gateway/routers/suggestions.py", "get_latest_suggestion",
         "3a54c1b89805836063a20183523940ca5a0a21db250fb517000b214b42bee48a"),
    )
    for target, name, digest in targets:
        original = subprocess.check_output(
            ["git", "--no-optional-locks", "--no-lazy-fetch", "show", COMMON["BASE"] + ":server/app/" + target],
            cwd=Path.cwd(), env=env, timeout=30,
        ).decode("utf-8-sig")
        path = server / "app" / target
        src = replace(path.read_text(encoding="utf-8-sig"), name, fragment(original, name), digest)
        if name == "get_latest_suggestion":
            src = src.replace("from app.services import suggestion_service",
                              "from app.services import session_service, suggestion_service")
        path.write_text(src, encoding="utf8")


def inject_prior(server):
    """同一个应用副本里复原上一版四个入口，未改动的部分保持一致。"""
    p = server / "app/persistence/database.py"
    src = p.read_text(encoding="utf-8-sig")
    before = before_history(src).replace(', "list_session_subagents"', "")
    p.write_text(replace(src, "_SHORT_READS", before,
                         "cd2de2bab9ba4f47e84b1c0817cd54dd9c1bd7b71642bee95cef6c695ff3a791"), encoding="utf8")

    p = server / "app/orchestration/workflow/store_view.py"
    src = p.read_text(encoding="utf-8-sig")
    before = fragment(src, "program_counts").replace("async_session_factory(bind=engine)", "async_session_factory()")
    src = replace(src, "program_counts", before, "5229a1b1f01d27844609d7f51b362c3b3553a4ef510468ac0256aa2df9cd8f38")
    body = fragment(src, "_attempt_rows").split("\n", 1)[1]
    before = fragment(src, "list_node_attempts").replace(
        "        return await _attempt_rows(s, node_id)", indent(body, "    ")
    )
    p.write_text(replace(src, "list_node_attempts", before,
                         "7aa36f76e43c4e39a615238d742e35b1276b5e60864a76db335f8ba7d55d56bf"), encoding="utf8")

    p = server / "app/gateway/routers/workflows.py"
    src = p.read_text(encoding="utf-8-sig")
    before = fragment(src, "list_node_attempts").replace(
        '    exists, attempts = await store.program_node_attempts(program_id, flow_key, node_key)\n'
        '    if not exists:\n        raise HTTPException(404, "工作流不存在")',
        '    await _program_or_404(program_id)\n'
        '    attempts = await store.list_node_attempts(program_id, flow_key, node_key)',
    )
    p.write_text(replace(src, "list_node_attempts", before,
                         "1aceec8bd47693b6021e5c3cb8a525968c63952da63c9d3d7d118959904c4b64"), encoding="utf8")


def inject_profiles(server, baseline):
    originals = {
        "app/persistence/database.py": "5dc1625e9b5f7d9fcc89e59a7930ae5a7f5e87c82ef30983b913716e2802738c",
        "app/gateway/routers/subagents.py": "4a2227467a4ca5591fdd1e794ce7d22d2eadf51e5f92e36c114932cbfcd0dd50",
    }
    for path, expected in originals.items():
        prior = (baseline / "server" / path).read_bytes().replace(b"\r\n", b"\n")
        if hashlib.sha256(prior).hexdigest() != expected:
            raise ValueError("档案列表基准不匹配")
        (server / path).write_bytes(prior)


def inject_collab(server, baseline, function):
    digests = {
        "list_session_candidates": "3f12f88a7d3afa749cff0bdc65b46d221809263b8cb6c50db47dce148ccbd2cf",
        "catalog_items": "8f83aa8cba0563d46f20fd3fae9aa0b7beca539db0ef7f619816f16304661a03",
    }
    path = "app/services/collaboration/resources.py"
    old = (baseline / "server" / path).read_text(encoding="utf-8-sig")
    now = (server / path).read_text(encoding="utf-8-sig")
    text = replace(now, function, fragment(old, function), digests[function])
    (server / path).write_text(text, encoding="utf8")
    prior = {
        "list_session_candidates": "892499e165c03ee212c3d6084559d3c2bd514366212af6af529f1ffd22e9708a",
        "catalog_items": "1883ace6fef2ce3e04892d728b7a267643545ee4cd982bbd15985c126f8c25d3",
    }
    path = "app/persistence/database.py"
    old = (baseline / "server" / path).read_text(encoding="utf-8-sig")
    source = (server / path).read_text(encoding="utf-8-sig")
    raw = replace(source, "_BORROWERS", fragment(old, "_BORROWERS"), prior[function])
    (server / path).write_text(raw, encoding="utf8")


def restore_workflow_entry(server, baseline):
    restore_checks(server, baseline, (
        ("gateway/routers/workflows.py", "_snapshot_or_404",
         "a13310560a72008fe21c6ce18811130e7ed7367a99b511f4d08d6e50959b8ece"),
        ("gateway/routers/workflows.py", "get_program",
         "5c2ba6147ac2bfd8eaca391324972618e041d408106e9bc03883c60f4736aaa8"),
    ))


def inject_workflow_pool(server, baseline):
    restore_checks(server, baseline, (
        ("orchestration/workflow/store_view.py", "load_program",
         "283339ed1717a308367f9051d6c9adbbd3f3b0646635a212c9febdef5dfd010a"),
        ("orchestration/workflow/store_view.py", "program_events",
         "9732be11c5849ab3a36d8c2d679df6ff226b91c4ffc679cae2e5cb3bba18b4eb"),
        ("orchestration/workflow/store_view.py", "list_programs",
         "4128ebb43f8f8caf4954d45bc15aa3124af1bdcd7e57f3c4c992f4d4837650fb"),
        ("orchestration/workflow/drift_read.py", "load_scope",
         "fe8112d96acd9d77cfd52cea2260bfb6dec9fb1cd4319850208ce04e33059af3"),
        ("persistence/database.py", "_BORROWERS",
         "8339a39aabb4172edba8bcf4a180ae34ac51f87e19a29d500aa23c7db2ccf5dc"),
        ("gateway/routers/workflows.py", "_snapshot_or_404",
         "a13310560a72008fe21c6ce18811130e7ed7367a99b511f4d08d6e50959b8ece"),
        ("gateway/routers/workflows.py", "get_program",
         "5c2ba6147ac2bfd8eaca391324972618e041d408106e9bc03883c60f4736aaa8"),
        ("gateway/routers/workflows.py", "list_session_workflows",
         "5a7737ad7c2fb018d49f5cd4ad40405dcb8cc9c4414ab6ab1743fb86e06effbf"),
        ("gateway/routers/workflows.py", "get_events",
         "6a50dabce5e92b7d8eadd6c91cca13f651bcf6e39d59a18f10e1dce7026683ec"),
        ("gateway/routers/workflows.py", "_scope_or_404",
         "b10c23eb327407a5556fe3d808c87f1423afd3b3ea651bfca1a064184781eeb8"),
        ("gateway/routers/workflows.py", "get_drift",
         "cbed51cf958757c3a5012544cb8dca24b769e6d99143063b1cfaf4a2afe4b487"),
        ("gateway/routers/workflows.py", "get_drift_diff",
         "6deae076397a1acb1653420f28aeb8b23c0cee47d8086efa8bd8590cda701060"),
    ))


def inject_workflow(server, baseline):
    restore_checks(server, baseline, (
        ("orchestration/workflow/store_view.py", "load_program",
         "181e46590d961ec17cb52a6db15800100eac991537ba761e591e75f4112e5d72"),
        ("orchestration/workflow/store_view.py", "load_fingerprint",
         "83c0970ff3ed8160b0bd1955262207cf8f0bfbeb2a044795043b4f2519cc050c"),
    ))


def inject_extensions(server, baseline):
    restore_checks(server, baseline, (
        ("persistence/database.py", "_BORROWERS",
         "982e22534e35e7aabef28d276a7a4ab7338e15d5351e49d666cf973b5926478e"),
        ("gateway/routers/skills_mcp.py", "list_skills",
         "9faa1f6544a0cf00498bbed09856004cd3cee27be4b0247dddf376aca84e26cd"),
        ("gateway/routers/skills_mcp.py", "list_mcp",
         "967a38bf9a747636ee679ce86dd1e6c99de6ce23e6a7867c46a9abb292a114a2"),
    ))


def inject_snapshots(server, baseline):
    restore_checks(server, baseline, (
        ("persistence/database.py", "_BORROWERS",
         "672445257c6fdb006240bd93707b6ffd0bf257e1016f5a023b8eaa186ada52b8"),
        ("gateway/routers/turns.py", "get_snapshot",
         "7a9a3c877e0a131a8a46c562fc1e7f097a4be46efeab91379f92a3f9a567d0ec"),
        ("gateway/routers/turn_activity.py", "list_snapshots",
         "0e0ed068978bfe70fd3cde4133d1638616df437e63108aaa80a9872a200ec85d"),
    ))


def inject_memory(server, baseline):
    checks = (
        ("persistence/database.py", "_BORROWERS",
         "122a36d1277cee6c349312a604bf293d2c1b71ba65a68a8b8b2a1ff4d6763573"),
        ("services/memory_service.py", "list_memories",
         "81754ad9806c36d160270b96d7a74187ef9109eeec02dd39317f4b4fdd205b3c"),
        ("services/memory_service.py", "count_memories",
         "3386188c508c5d48f7f8b613e2839a08e6612f3d3a1aa0b90fa57f88c5384eef"),
        ("gateway/routers/memories.py", "list_memories",
         "6dcccd9ccb128271214a606934a1fc11f09caa3bd3c34c87f4368dac1e4a739d"),
    )
    restore_checks(server, baseline, checks)


def restore_checks(server, baseline, checks):
    for path, func, digest in checks:
        old = (baseline / "server/app" / path).read_text(encoding="utf8")
        target = server / "app" / path
        text = replace(target.read_text(encoding="utf8"), func, fragment(old, func), digest)
        target.write_text(text, encoding="utf8")


def trial(root, version, position, rounds, *, history=False, cards=False, native=None,
          profiles=None, collab=None, catalog=None, memory=None, snapshots=None, extensions=None, workflow=None,
          workflow_pool=None):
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
    if workflow:
        # 108 只测字段投影和排序；A/B 都回到其原始 HTTP 入口，不混入 110 会话借位。
        restore_workflow_entry(server, workflow)
    if version == "A":
        if workflow_pool:
            inject_workflow_pool(server, workflow_pool)
        elif workflow:
            inject_workflow(server, workflow)
        elif extensions:
            inject_extensions(server, extensions)
        elif snapshots:
            inject_snapshots(server, snapshots)
        elif memory:
            inject_memory(server, memory)
        elif collab or catalog:
            inject_collab(server, collab or catalog, "catalog_items" if catalog else "list_session_candidates")
        elif profiles:
            inject_profiles(server, profiles)
        elif cards:
            inject_cards(server, env)
        elif history:
            inject_history(server, env)
        else:
            inject_prior(server)
    runner = PROFILES if profiles else CARDS if cards else HISTORY if history else CASE
    extra = [str(native)] if native and cards and version == "B" else []
    if workflow_pool:
        runner = TOOLS / "backend-qa/python_workflow_pool.py"
    if workflow:
        runner = TOOLS / "backend-qa/python_workflow_views.py"
    if extensions:
        runner = TOOLS / "backend-qa/python_extension_views.py"
    if snapshots:
        runner = TOOLS / "backend-qa/python_snapshot_views.py"
    if memory:
        runner = TOOLS / "backend-qa/python_memory_panel.py"
    if collab or catalog:
        runner, extra = COLLAB, ["catalog" if catalog else "candidates"]
    proc = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", "-u", str(runner),
                           version, str(position), str(rounds), *extra], cwd=server, env=env,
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
    modes = parser.add_mutually_exclusive_group()
    modes.add_argument("--profiles-baseline", type=Path, help="配置与成员档案实际 GET 比较")
    modes.add_argument("--collab-baseline", type=Path, help="对照旧版协作引用会话选择器")
    modes.add_argument("--catalog-baseline", type=Path, help="对照旧版协作资源选项")
    modes.add_argument("--memory-baseline", type=Path, help="记忆面板投影与计数")
    modes.add_argument("--snapshot-baseline", type=Path, help="旧、新快照 JSON 与仅读取公开字段行为")
    modes.add_argument("--workflow-pool-baseline", type=Path, help="只读工作流短时借位和归还")
    modes.add_argument("--workflow-baseline", type=Path, help="程序快照、漂移指纹的隔离投影")
    modes.add_argument("--extension-baseline", type=Path, help="技能与工具菜单与明细 GET")
    modes.add_argument("--history", action="store_true", help="压缩块与建议卡只读比较")
    modes.add_argument("--session-cards", action="store_true", help="任务、产物与审计卡片只读比较")
    parser.add_argument("--native", type=Path, help="仅会话卡片：额外对照同库只读 Rust 构建")
    args = parser.parse_args()
    if args.native:
        if not args.session_cards:
            parser.error("--native 只能用于 --session-cards")
        args.native = args.native.resolve(strict=True)
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-short-read-") as folder:
        root = Path(folder).resolve()
        results = []
        for i, version in enumerate("AB" if args.quick else "ABBA"):
            data = trial(root, version, i, args.rounds, history=args.history, cards=args.session_cards,
                         native=args.native, profiles=args.profiles_baseline,
                         collab=args.collab_baseline, catalog=args.catalog_baseline, memory=args.memory_baseline,
                         snapshots=args.snapshot_baseline, extensions=args.extension_baseline,
                         workflow=args.workflow_baseline, workflow_pool=args.workflow_pool_baseline)
            if results:
                if (args.memory_baseline or args.snapshot_baseline or args.extension_baseline
                        or args.workflow_baseline or args.workflow_pool_baseline):
                    old, new = results[0]["receipts"], data["receipts"]
                    differences = [url for url in set(old) | set(new) if old.get(url) != new.get(url)]
                    assert not differences, differences
                assert results[0]["contract"] == data["contract"]
                if args.workflow_pool_baseline:
                    assert results[0]["spec"] == data["spec"]
            results.append(data)
            print("trial", i, version, data["timing"], flush=True)
        print("READS_JSON=" + json.dumps(results))


if __name__ == "__main__":
    main()
