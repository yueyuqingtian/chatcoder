"""v3.6: Skills 扫描器 —— 自动发现外部工具的技能文件。

支持的扫描来源：
- Codex: .codex/skills/*.md (项目级) 或 ~/.codex/skills/*.md (全局)
- CodeBuddy: .codebuddy/skills/*.md (项目级) 或 ~/.codebuddy/skills/*.md
- Qoder: .qoder/skills/*.md (项目级) 或 ~/.qoder/skills/*.md
- Trae: .trae/skills/*.md (项目级) 或 ~/.trae/skills/*.md

每个 .md 文件代表一个技能，文件名（去后缀）作为技能名，
文件内容作为技能指令。

MCP 配置扫描来源：
- Codex: .codex/mcp.json 或 ~/.codex/mcp.json
- CodeBuddy: .codebuddy/mcp.json 或 ~/.codebuddy/mcp.json
- Qoder: .qoder/mcp.json 或 ~/.qoder/mcp.json
- Trae: .trae/mcp.json 或 ~/.trae/mcp.json

也支持标准 MCP 配置：
- .mcp.json (项目根)
- ~/.claude/mcp.json (Claude Code 风格)
"""
import asyncio
import json
import logging
import os
import re
from dataclasses import dataclass, field
from pathlib import Path

logger = logging.getLogger(__name__)

# 外部工具扫描目录配置
_TOOL_DIRS: dict[str, list[str]] = {
    "claude": [".claude", ".claude"],
    "codex": [".codex", ".codex"],
    "codebuddy": [".codebuddy", ".codebuddy"],
    "qoder": [".qoder", ".qoder"],
    "trae": [".trae", ".trae"],
}

# 每种工具在项目级和全局级（~）下的相对路径
def _scan_dirs(source: str) -> tuple[Path, Path]:
    """返回 (项目级目录, 全局级目录)。"""
    dir_name = _TOOL_DIRS.get(source, [f".{source}", f".{source}"])[0]
    project_dir = Path(dir_name)
    home_dir = Path.home() / dir_name
    return project_dir, home_dir


@dataclass
class ScannedSkill:
    """扫描到的技能信息。"""
    name: str
    display_name: str
    description: str
    source: str  # codex / codebuddy / qoder / trae
    path: str
    content: str
    trigger: str = ""
    tools: list[str] = field(default_factory=list)
    tags: list[str] = field(default_factory=list)
    meta: dict = field(default_factory=dict)


@dataclass
class ScannedMcpServer:
    """扫描到的 MCP Server 配置。"""
    name: str
    display_name: str
    description: str
    source: str  # codex / codebuddy / qoder / trae / mcp_standard
    path: str
    transport: str  # stdio / sse / websocket
    command: str = ""
    args: list[str] = field(default_factory=list)
    env: dict = field(default_factory=dict)
    url: str = ""
    meta: dict = field(default_factory=dict)
    tools: list = field(default_factory=list)  # v4.8: MCP tools/list 结果缓存


def _scan_plugin_skills() -> list[ScannedSkill]:
    """扫描本工具自己的插件目录下的技能：`~/.chatcoder/plugins/<market>/<plugin>/skills/**`。

    plan-308-1542 需求2：拓展-插件里安装的技能此前不在「刷新扫描」的覆盖范围内
    （扫描器只认 .claude/.codex/.codebuddy/.qoder/.trae），用户重新扫描也扫不到，
    只能靠安装那一刻的注册——重装/手动放置的插件技能因此长期不可见。
    """
    skills: list[ScannedSkill] = []
    root = Path.home() / ".chatcoder" / "plugins"
    try:
        if not root.is_dir():
            return skills
        for plugin_dir in sorted(p for p in root.iterdir() if p.is_dir() and not p.name.startswith(".")):
            for skills_root in (plugin_dir / "skills", plugin_dir):
                if not skills_root.is_dir():
                    continue
                found_any = False
                for entry in sorted(skills_root.iterdir()):
                    if entry.is_dir():
                        for md_name in ("SKILL.md", "skill.md"):
                            md = entry / md_name
                            if md.is_file():
                                sk = _parse_skill_file(md, "plugin", True)
                                if sk:
                                    skills.append(_prefix_plugin(sk, plugin_dir.name))
                                    found_any = True
                                break
                    elif entry.suffix.lower() in (".md", ".yaml", ".yml"):
                        if entry.name.lower() == "skill.md":
                            continue
                        sk = (_parse_skill_file(entry, "plugin", True)
                              if entry.suffix.lower() == ".md"
                              else _parse_skill_file_yml(entry, "plugin", True))
                        if sk:
                            skills.append(_prefix_plugin(sk, plugin_dir.name))
                            found_any = True
                if found_any:
                    break  # plugin_dir/skills 命中后不再把插件根当技能目录
    except OSError as e:
        logger.debug("扫描插件技能目录失败(非阻塞): %s", e)
    return skills


def _prefix_plugin(sk: ScannedSkill, plugin_name: str) -> ScannedSkill:
    """给插件技能名加 `{plugin}:` 前缀，与安装时注册的命名保持一致。

    plan-308-1542 需求2：安装路径（plugin_service._register_contributed_skills）
    用的是 `{plugin}:{skill}`；扫描路径若用裸技能名，会在技能表里产生
    "同一技能两行"（一行带前缀、一行不带），用户看到重复且部分不可用。
    """
    sk.name = f"{plugin_name}:{sk.name}"
    sk.meta = {**(sk.meta or {}), "plugin": plugin_name, "plugin_dir": str(
        Path(sk.path).parent.parent if Path(sk.path).name.lower() == "skill.md" else Path(sk.path).parent
    )}
    return sk


def scan_all_skills(workspace_root: str | None = None) -> list[ScannedSkill]:
    """扫描所有外部工具的技能文件。

    Args:
        workspace_root: 项目工作目录。None 时仅扫描全局级。

    Returns:
        扫描到的技能列表（去重后）。
    """
    results: list[ScannedSkill] = []
    seen_names: set[str] = set()

    for source in _TOOL_DIRS:
        try:
            skills = _scan_source_skills(source, workspace_root)
            for skill in skills:
                if skill.name not in seen_names:
                    seen_names.add(skill.name)
                    results.append(skill)
        except Exception as e:
            logger.debug("扫描 %s 技能失败(非阻塞): %s", source, e)

    # plan-308-1542 需求2：本工具自己的插件目录（~/.chatcoder/plugins）也要能被扫描覆盖
    try:
        for skill in _scan_plugin_skills():
            if skill.name not in seen_names:
                seen_names.add(skill.name)
                results.append(skill)
    except Exception as e:
        logger.debug("扫描插件技能失败(非阻塞): %s", e)

    return results


def _scan_source_skills(source: str, workspace_root: str | None) -> list[ScannedSkill]:
    """扫描单个来源的技能文件。"""
    project_dir, home_dir = _scan_dirs(source)
    skills_dir_project = project_dir / "skills"
    skills_dir_home = home_dir / "skills"

    skills: list[ScannedSkill] = []
    search_dirs: list[tuple[Path, bool]] = []  # (dir, is_global)

    if workspace_root:
        ws_skills = Path(workspace_root) / skills_dir_project
        if ws_skills.is_dir():
            search_dirs.append((ws_skills, False))
    if skills_dir_home.is_dir():
        search_dirs.append((skills_dir_home, True))

    for skills_dir, is_global in search_dirs:
        try:
            for md_file in sorted(skills_dir.glob("*.md")):
                skill = _parse_skill_file(md_file, source, is_global)
                if skill:
                    skills.append(skill)
            # 也扫描 YAML 格式
            for yml_file in sorted(skills_dir.glob("*.yaml")) + sorted(skills_dir.glob("*.yml")):
                skill = _parse_skill_file_yml(yml_file, source, is_global)
                if skill:
                    skills.append(skill)
            # 目录技能：skills/<name>/SKILL.md
            # 这是 `npx skills add`、Claude/Codex 等工具的安装形态（v3.6 补齐，
            # 原先只认平铺 *.md，导致 CLI 安装的技能扫不到）。
            for sub in sorted(d for d in skills_dir.iterdir() if d.is_dir()):
                # 跳过 .system 等隐藏内部目录（Codex 自带系统技能，非用户技能）
                if sub.name.startswith("."):
                    continue
                for sk_name in ("SKILL.md", "skill.md"):
                    sk_path = sub / sk_name
                    if sk_path.is_file():
                        skill = _parse_skill_file(sk_path, source, is_global)
                        if skill:
                            skills.append(skill)
                        break
        except OSError as e:
            logger.debug("扫描目录 %s 失败: %s", skills_dir, e)

    return skills


def _parse_skill_file(md_path: Path, source: str, is_global: bool) -> ScannedSkill | None:
    """解析 Markdown 格式的技能文件。"""
    try:
        content = md_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None

    # 目录技能（skills/<name>/SKILL.md）用目录名作技能名，
    # 否则所有目录技能都会因文件名相同而收敛成一个 "SKILL"。
    name = md_path.parent.name if md_path.name.lower() == "skill.md" else md_path.stem
    display_name = name.replace("_", " ").replace("-", " ").title()

    # 尝试从 Front Matter 提取元数据
    trigger = ""
    tools: list[str] = []
    tags: list[str] = []
    desc = ""
    body = content

    # YAML front matter: ---\n...\n---
    fm_match = re.match(r"^---\s*\n(.*?)\n---\s*\n(.*)", content, re.DOTALL)
    if fm_match:
        fm_text = fm_match.group(1)
        body = fm_match.group(2).strip()
        for line in fm_text.split("\n"):
            if ":" in line:
                key, _, val = line.partition(":")
                key = key.strip().lower()
                val = val.strip().strip('"').strip("'")
                if key in ("description", "desc"):
                    desc = val
                elif key in ("trigger", "when"):
                    trigger = val
                elif key in ("tools", "tool"):
                    tools = [t.strip() for t in val.split(",") if t.strip()]
                elif key in ("tags", "tag"):
                    tags = [t.strip() for t in val.split(",") if t.strip()]
                elif key in ("name", "title", "display_name"):
                    display_name = val
    else:
        # 从正文第一行提取标题
        first_line = content.strip().split("\n")[0] if content.strip() else ""
        if first_line.startswith("#"):
            display_name = first_line.lstrip("#").strip()
        desc = display_name

    return ScannedSkill(
        name=name,
        display_name=display_name,
        description=desc or display_name,
        source=source,
        path=str(md_path),
        content=body or content,
        trigger=trigger,
        tools=tools,
        tags=tags,
        meta={"is_global": is_global},
    )


def _parse_skill_file_yml(yml_path: Path, source: str, is_global: bool) -> ScannedSkill | None:
    """解析 YAML 格式的技能文件。"""
    try:
        content = yml_path.read_text(encoding="utf-8")
    except (OSError, UnicodeDecodeError):
        return None

    name = yml_path.stem
    display_name = name.replace("_", " ").replace("-", " ").title()

    # 简易 YAML 解析（不依赖 pyyaml）
    trigger = ""
    desc = ""
    tools: list[str] = []
    tags: list[str] = []
    body = content

    for line in content.split("\n"):
        if ":" in line:
            key, _, val = line.partition(":")
            key = key.strip().lower()
            val = val.strip().strip('"').strip("'")
            if key in ("description", "desc"):
                desc = val
            elif key in ("trigger", "when"):
                trigger = val
            elif key in ("tools", "tool"):
                tools = [t.strip() for t in val.split(",") if t.strip()]
            elif key in ("tags", "tag"):
                tags = [t.strip() for t in val.split(",") if t.strip()]
            elif key in ("name", "title"):
                display_name = val
            elif key in ("content", "instructions", "body"):
                body = val

    return ScannedSkill(
        name=name,
        display_name=display_name,
        description=desc or display_name,
        source=source,
        path=str(yml_path),
        content=body,
        trigger=trigger,
        tools=tools,
        tags=tags,
        meta={"is_global": is_global},
    )


# ───────────────────────────────────────────────────────────────────
# MCP Server 扫描
# ───────────────────────────────────────────────────────────────────

def scan_all_mcp_servers(workspace_root: str | None = None) -> list[ScannedMcpServer]:
    """扫描所有外部工具的 MCP 配置文件。

    搜索以下文件：
    - .codex/mcp.json, .codebuddy/mcp.json, .qoder/mcp.json, .trae/mcp.json
    - .mcp.json (标准 MCP 配置)
    - ~/.claude/mcp.json (Claude Code 风格)

    Args:
        workspace_root: 项目工作目录。

    Returns:
        扫描到的 MCP Server 列表（去重后）。
    """
    results: list[ScannedMcpServer] = []
    seen_names: set[str] = set()

    # 搜索路径列表
    search_paths: list[tuple[str, str, bool]] = []  # (source, file_path, is_global)

    if workspace_root:
        ws = Path(workspace_root)
        for source in _TOOL_DIRS:
            dir_name = _TOOL_DIRS[source][0]
            search_paths.append((source, str(ws / dir_name / "mcp.json"), False))
        # 标准 MCP 配置
        search_paths.append(("mcp_standard", str(ws / ".mcp.json"), False))

    # 全局级
    for source in _TOOL_DIRS:
        dir_name = _TOOL_DIRS[source][0]
        search_paths.append((source, str(Path.home() / dir_name / "mcp.json"), True))
    # Claude Code 风格
    search_paths.append(("mcp_standard", str(Path.home() / ".claude" / "mcp.json"), True))

    for source, file_path, is_global in search_paths:
        try:
            p = Path(file_path)
            if not p.is_file():
                continue
            servers = _parse_mcp_config(p, source, is_global)
            for srv in servers:
                if srv.name not in seen_names:
                    seen_names.add(srv.name)
                    results.append(srv)
        except Exception as e:
            logger.debug("解析 MCP 配置 %s 失败(非阻塞): %s", file_path, e)

    return results


def resolve_workspace_placeholder(arg: str, workspace_root: str | None,
                                  session_id: int | None = None) -> str:
    """解析命令行参数中的占位符：`${workspaceFolder}` 与 `${sessionId}`。

    VSCode 系 MCP 配置常用 `${workspaceFolder}` 表示项目根；chatcoder 不做变量替换，
    字面量会原样传给子进程，导致 codegraph 等 server 以错误路径初始化索引、
    查询时 projectPath 不匹配而挂起直到超时。这里在 spawn 前替换为实际工作区路径；
    无工作区上下文时返回空串（由调用方过滤，避免传空参数破坏命令行）。

    plan-282-1441（#8）：新增 `${sessionId}`——内置「开发调试」MCP 需要知道自己在为
    哪个聊天会话服务（调试会话状态由主服务进程按会话隔离持有，见 services/debug_service）。

    运行时调用路径（tools/mcp_wrapper.py）与握手路径（fetch_mcp_tools）共用本函数，
    避免两套实现漂移——此前握手路径完全没有替换逻辑，是 codegraph 握手失败的次生原因。
    """
    out = arg
    if "${workspaceFolder}" in out:
        if not workspace_root:
            return ""
        out = out.replace("${workspaceFolder}", str(workspace_root))
    if "${sessionId}" in out:
        if session_id is None:
            return ""
        out = out.replace("${sessionId}", str(session_id))
    return out


def resolve_workspace_args(args: list | None, workspace_root: str | None,
                           session_id: int | None = None) -> list[str]:
    """对 args 逐项做占位符替换，并剔除因无上下文而变空的参数。"""
    out: list[str] = []
    for a in args or []:
        resolved = resolve_workspace_placeholder(str(a), workspace_root, session_id)
        if resolved:
            out.append(resolved)
    return out


async def fetch_mcp_tools(
    command: str, args: list[str], env: dict,
    root_path: str | None = None,
) -> list[dict]:
    """通过 stdio 与 MCP server 握手并获取 tools/list。

    v4.8: 扫描时填充 tools 列表，解决 agent 看不到 MCP 工具的问题。
    v6.0: 支持传入 root_path（转为 rootUri），codegraph 等 server 依赖它定位项目。
    v6.5: 整段握手加硬超时 + Windows 进程树强杀——部分 MCP server（如 codegraph）
    不响应握手且 kill 后仍有子进程持有管道，导致创建/导入接口永久挂起。

    参数语义（勿混淆）：
    - `root_path`：**项目工作区根**（如 D:\\myProject\\chatcoder），转成 rootUri 传给 server；
    - `McpServer.path`：**原始 MCP 配置文件路径**（如 ~/.cursor/mcp.json），不能当 root_path 用。
    """
    if not command:
        return []

    # 占位符替换必须发生在握手路径——codegraph 的 args 含 ${workspaceFolder}，
    # 未替换时子进程拿到字面量字符串，无法定位项目（握手一直等待直到超时）。
    resolved_args = resolve_workspace_args(args, root_path)

    full_env = {**os.environ, **env}
    try:
        proc = await asyncio.create_subprocess_exec(
            command, *resolved_args,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            env=full_env,
            # plan-20261020-pts：工具清单较大的 MCP 服务一行 JSON 就可能超过默认 64KB 读取上限
            limit=16 * 1024 * 1024,
        )
    except Exception:
        return []

    try:
        return await asyncio.wait_for(
            _fetch_mcp_tools_handshake(proc, root_path),
            timeout=15,
        )
    except Exception:
        return []
    finally:
        await _terminate_process_tree(proc)


async def _fetch_mcp_tools_handshake(
    proc: asyncio.subprocess.Process, root_path: str | None,
) -> list[dict]:
    """单次 MCP initialize + tools/list 握手（由 fetch_mcp_tools 包硬超时）。"""
    init_params: dict = {
        "protocolVersion": "2024-11-05", "capabilities": {},
        "clientInfo": {"name": "chatcoder", "version": "4.8"},
    }
    if root_path:
        p = str(root_path).replace("\\", "/")
        if not p.startswith("/"):
            p = "/" + p
        init_params["rootUri"] = f"file://{p}"
    init_req = {"jsonrpc": "2.0", "id": 0, "method": "initialize", "params": init_params}
    proc.stdin.write((json.dumps(init_req) + "\n").encode())
    await proc.stdin.drain()
    await asyncio.wait_for(proc.stdout.readline(), timeout=5)

    # initialized notification
    notif = {"jsonrpc": "2.0", "method": "notifications/initialized"}
    proc.stdin.write((json.dumps(notif) + "\n").encode())
    await proc.stdin.drain()

    # tools/list
    list_req = {"jsonrpc": "2.0", "id": 1, "method": "tools/list"}
    proc.stdin.write((json.dumps(list_req) + "\n").encode())
    await proc.stdin.drain()

    deadline = asyncio.get_event_loop().time() + 5
    while asyncio.get_event_loop().time() < deadline:
        try:
            line = await asyncio.wait_for(
                proc.stdout.readline(),
                timeout=max(1, deadline - asyncio.get_event_loop().time()),
            )
        except asyncio.TimeoutError:
            break
        if not line:
            break
        text = line.decode("utf-8", errors="replace").strip()
        if not text:
            continue
        try:
            resp = json.loads(text)
        except json.JSONDecodeError:
            continue
        if resp.get("id") == 1:
            tools = resp.get("result", {}).get("tools", [])
            return tools if isinstance(tools, list) else []
    return []


async def _terminate_process_tree(proc: asyncio.subprocess.Process) -> None:
    """结束 MCP 握手子进程（含子进程树），最多等待 5s，绝不阻塞调用方。"""
    if proc.returncode is None:
        try:
            if os.name == "nt" and proc.pid:
                killer = await asyncio.create_subprocess_exec(
                    "taskkill", "/F", "/T", "/PID", str(proc.pid),
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.DEVNULL,
                )
                try:
                    await asyncio.wait_for(killer.wait(), timeout=5)
                except Exception:
                    pass
            else:
                proc.kill()
        except Exception:
            try:
                proc.kill()
            except Exception:
                pass
    try:
        await asyncio.wait_for(proc.wait(), timeout=5)
    except Exception:
        pass
    # 显式关闭管道，避免 Windows Proactor 在进程树强杀后残留未关闭 transport 告警
    for stream in (proc.stdin, proc.stdout, proc.stderr):
        if stream is not None:
            try:
                stream.close()
            except Exception:
                pass


def _parse_mcp_config(
    config_path: Path, source: str, is_global: bool,
) -> list[ScannedMcpServer]:
    """解析 MCP 配置文件。

    支持两种格式：
    1. 标准格式: {"mcpServers": {"name": {"command": "...", "args": [...]}}}
    2. 简单格式: {"name": {"command": "...", "args": [...]}}
    3. Claude Code 格式: {"mcpServers": {...}} 同标准
    """
    try:
        raw = config_path.read_text(encoding="utf-8")
        data = json.loads(raw)
    except (OSError, json.JSONDecodeError) as e:
        logger.debug("MCP 配置解析失败 %s: %s", config_path, e)
        return []

    if not isinstance(data, dict):
        return []

    # 提取 servers 字典
    servers_dict = data.get("mcpServers") or data.get("mcp_servers") or data
    if not isinstance(servers_dict, dict):
        return []

    results: list[ScannedMcpServer] = []
    for name, config in servers_dict.items():
        if not isinstance(config, dict):
            continue

        command = config.get("command", "")
        args = config.get("args", [])
        env = config.get("env", {})
        url = config.get("url", "")
        transport = config.get("transport", "")

        # 推断 transport
        if not transport:
            if url:
                transport = "sse"
            elif command:
                transport = "stdio"
            else:
                transport = "stdio"

        display_name = config.get("displayName") or config.get("name") or name
        description = config.get("description", "")

        results.append(ScannedMcpServer(
            name=name,
            display_name=display_name,
            description=description,
            source=source,
            path=str(config_path),
            transport=transport,
            command=command,
            args=args if isinstance(args, list) else [],
            env=env if isinstance(env, dict) else {},
            url=url,
            meta={"is_global": is_global},
        ))

    return results


# ───────────────────────────────────────────────────────────────────
# v6: 云端技能仓库（第15点：配置 git url 拉取技能仓库并导入）
# ───────────────────────────────────────────────────────────────────

async def clone_skill_repo(url: str, dest_dir: str) -> dict:
    """克隆/更新技能仓库到本地缓存目录。

    Returns:
        {"ok": bool, "error": str, "dir": str}
    """
    import subprocess
    dest = Path(dest_dir)
    dest.parent.mkdir(parents=True, exist_ok=True)
    if dest.is_dir():
        # 首次浅克隆后增量取回共同基点以上的新提交。再次限定 depth=1 会切断
        # 父子关系，即使正常快进也可能报 unrelated histories。绝不重写本地提交。
        meta = dest / ".git"
        if dest.is_symlink() or not meta.is_dir() or meta.is_symlink():
            return {"ok": False, "error": "该目录不是本机 Git 缓存，请核对后再同步", "dir": str(dest)}
        state = await asyncio.to_thread(
            subprocess.run, ["git", "--no-optional-locks", "status", "--porcelain", "-z"],
            cwd=str(dest), capture_output=True,
        )
        if state.returncode or state.stdout:
            return {"ok": False, "error": "仓库存在本地修改或状态异常，未覆盖原资料", "dir": str(dest)}
        r = await asyncio.to_thread(
            subprocess.run, ["git", "pull", "--no-rebase", "--ff-only", "--no-recurse-submodules"],
            cwd=str(dest), capture_output=True, text=True, encoding="utf-8", errors="replace",
        )
    else:
        r = await asyncio.to_thread(
            subprocess.run, ["git", "clone", "--depth", "1", "--no-recurse-submodules", "--", url, str(dest)],
            capture_output=True, text=True,
        )
    if r.returncode != 0:
        return {"ok": False, "error": (r.stderr or r.stdout or "git 失败").strip()[:500], "dir": str(dest)}
    return {"ok": True, "error": "", "dir": str(dest)}


def _parse_skill_frontmatter(text: str) -> dict:
    """解析技能 md 的 YAML frontmatter（description/trigger/tools）。"""
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n", text, re.DOTALL)
    out: dict = {}
    if not m:
        return out
    body = m.group(1)
    for line in body.splitlines():
        if ":" in line:
            key, _, val = line.partition(":")
            key = key.strip().lower()
            val = val.strip().strip("\"'")
            if key == "description":
                out["description"] = val
            elif key == "trigger":
                out["trigger"] = val
            elif key == "name":
                out["display_name"] = val
    return out


def parse_skill_markdown(path: Path | str) -> tuple[dict, str]:
    """解析技能 md 文件（v1.1 公开函数：本地导入接口用）。

    解析 YAML frontmatter（name/display_name/description/trigger/tools/auto_load），
    无 frontmatter 时 meta 为空、content 为全文。
    Returns: (meta: dict, content: str)
    """
    p = Path(path)
    try:
        text = p.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return {}, ""
    meta: dict = {}
    content = text.strip()
    m = re.match(r"^---\s*\n(.*?)\n---\s*\n", text, re.DOTALL)
    if m:
        content = text[m.end():].strip()
        for line in m.group(1).splitlines():
            if ":" in line:
                key, _, val = line.partition(":")
                key = key.strip().lower()
                val = val.strip().strip("\"'")
                if not key or not val:
                    continue
                if key in ("description", "desc"):
                    meta["description"] = val
                elif key in ("trigger", "when"):
                    meta["trigger"] = val
                elif key in ("name", "title", "display_name"):
                    meta["display_name"] = val
                elif key in ("tools", "tool"):
                    if isinstance(val, str):
                        meta["tools"] = [t.strip() for t in val.split(",") if t.strip()]
                elif key in ("auto_load", "autoload"):
                    meta["auto_load"] = str(val).lower() in ("true", "1", "yes", "on")
    if not meta.get("display_name"):
        # 无 frontmatter：正文第一行标题作展示名
        first_line = content.split("\n")[0].strip() if content else ""
        if first_line.startswith("#"):
            meta["display_name"] = first_line.lstrip("#").strip()
    return meta, content


def list_repo_skills(repo_dir: str) -> list[dict]:
    """扫描仓库中的技能文件。

    支持两种格式：
    - skills/<name>.md       单文件技能
    - skills/<name>/SKILL.md 目录技能（claude/agents 风格）

    Returns:
        [{name, display_name, description, path, content, trigger, tools}]
    """
    base = Path(repo_dir)
    if not base.is_dir():
        return []
    skills_dir = base / "skills"
    candidates: list[Path] = []
    if skills_dir.is_dir():
        # 单文件: skills/*.md
        candidates += [p for p in skills_dir.iterdir() if p.is_file() and p.suffix.lower() == ".md"]
        # 目录技能: skills/<name>/SKILL.md
        for sub in skills_dir.iterdir():
            if sub.is_dir():
                for sk in ("SKILL.md", "skill.md"):
                    p = sub / sk
                    if p.is_file():
                        candidates.append(p)
                        break
    else:
        # 无 skills 目录时，扫描仓库根的一级 *.md（如 README.md 之外可能含技能）
        candidates += [p for p in base.iterdir() if p.is_file() and p.suffix.lower() == ".md"]

    out: list[dict] = []
    seen: set[str] = set()
    for p in candidates:
        try:
            text = p.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        if not text.strip():
            continue
        rel = str(p.relative_to(base)).replace("\\", "/")
        fm = _parse_skill_frontmatter(text)
        # 技能名：目录技能用目录名，单文件用文件名（去掉 .md）
        name = p.parent.name if p.name.lower() == "skill.md" else p.stem
        if name in seen:
            continue
        seen.add(name)
        # 去除 frontmatter 后再存内容
        content = re.sub(r"^---\s*\n.*?\n---\s*\n", "", text, count=1, flags=re.DOTALL).strip()
        out.append({
            "name": name,
            "display_name": fm.get("display_name", name),
            "description": fm.get("description", content[:120].replace("\n", " ")),
            "path": rel,
            "content": content,
            "trigger": fm.get("trigger", ""),
            "tools": [],
        })
    return out
