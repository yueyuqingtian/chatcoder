"""从工具参数和命令文本提取候选路径的纯解析规则。"""
from __future__ import annotations

import glob as _glob
import os
import re as _re
from pathlib import Path

from .rollback_files import (
    logger,
)


# ── 写盘记录（v9 精确回滚依据）──

def resolve_write_paths(tool: str, args: dict) -> list[str]:
    """从工具参数解析目标文件路径（agent_loop 与回滚共用）。

    plan-89-387: 补齐路径键名别名（file_path/filepath）——此前只认 args.path，
    模型用别名传参时不落写盘记录、不生成 change_stat，表现为「工具卡没有 +N -M、
    展开看不到变更」（executor / approval_policy 早已识别这些别名）。
    """
    args = args or {}
    if tool == "multi_file_edit":
        paths: list[str] = []
        edits = args.get("edits")
        if isinstance(edits, list):
            for e in edits:
                if not isinstance(e, dict):
                    continue
                p = e.get("path") or e.get("file_path") or e.get("filepath")
                if isinstance(p, str) and p.strip():
                    paths.append(p.strip())
        return paths
    for key in ("path", "file_path", "filepath"):
        p = args.get(key)
        if isinstance(p, str) and p.strip():
            return [p.strip()]
    return []


# ── 工具伪装兜底（v25）：从 shell 命令解析候选写盘路径 ──
# 模型常把文件写入伪装成 terminal_exec 命令（重定向 / Set-Content / Out-File /
# python open(...,'w') / node writeFileSync 等），这些调用不在 _WRITE_TOOLS 白名单里，
# 原逻辑完全不留痕，前端展开看不到文件变更。这里从命令文本解析候选路径，
# agent_loop 在执行前后对比文件内容，检测真实变更并登记回滚记录。

_PATH_TOKEN = r'(?:"(?:\\.|[^"])*"|\'(?:\\.|[^\'])*\'|[^\s"\'<>&|;=,]+)'


def _unquote_token(raw: str) -> str:
    raw = raw.strip()
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in ('"', "'"):
        return raw[1:-1]
    return raw


def _mask_quoted(command: str) -> str:
    """把引号内的内容换成空格（位置不变）：引号里的 > / >> 是正则、泛型或比较，不是重定向。"""
    chars = list(command)
    i, n = 0, len(command)
    while i < n:
        c = command[i]
        if c in ("'", '"'):
            j = i + 1
            while j < n and command[j] != c:
                j += 2 if (c == '"' and command[j] in ("\\", "`")) else 1
            for k in range(i + 1, min(j, n)):
                chars[k] = " "
            i = j + 1
            continue
        i += 1
    return "".join(chars)


_NULL_TARGETS = frozenset({"nul", "con", "/dev/null", "$null"})
_REDIRECT_PATH_RE = _re.compile(r'\s*(?P<p>' + _PATH_TOKEN + r')')


def _static_path(p: str) -> bool:
    """能静态确定的路径：含 $变量（$env:TEMP\\x、$PWD/…）的路径执行前无法展开，不当作工作区相对路径。"""
    return bool(p) and "$" not in p


def _redirect_targets(command: str) -> list[str]:
    """重定向写盘：> file / >> file / 1> file / 2> file（排除 >&1 等 fd 引用与空设备）。

    plan-20261020-pts：只认引号外的 >（-Pattern "List<A>> x" 里的 >> 不是重定向），
    $null 视为空设备——此前这两类在工作流节点里被判成「写入范围之外的文件」，命令整条被拦。
    """
    out: list[str] = []
    masked = _mask_quoted(command)
    for m in _re.finditer(r'(?<![<>=-])>+', masked):
        mm = _REDIRECT_PATH_RE.match(command, m.end())
        if not mm:
            continue
        p = _unquote_token(mm.group("p"))
        if p and p.lower() not in _NULL_TARGETS and _static_path(p):
            out.append(p)
    return out


_CMDLET_PATH_PARAM_RE = _re.compile(r'(?<!\w)-(?:Path|FilePath|Destination|LiteralPath)\s+(?P<p>' + _PATH_TOKEN + r')', _re.I)
_CMDLET_VALUE_RE = _re.compile(r'\s-(?:Value|Body|InputObject|Content|ItemType|Force|Encoding)\b', _re.I)
_CMDLET_RE = _re.compile(
    r'\b(?P<cmd>Set-Content|Add-Content|Out-File|Clear-Content|Set-Item|New-Item|Copy-Item|Move-Item)\b(?P<seg>[^\r\n;|]*)',
    _re.I,
)


def _cmdlet_targets(command: str) -> list[str]:
    """PowerShell 写盘 cmdlet：优先 -Path/-FilePath 参数，缺省取首个非 -flag 位置参数。"""
    out: list[str] = []
    for m in _CMDLET_RE.finditer(command):
        seg = m.group("seg")
        pm = _CMDLET_PATH_PARAM_RE.search(seg)
        if pm:
            out.append(_unquote_token(pm.group("p")))
            continue
        # 无 -Path 参数：跳过 -Value/-Body 等值参数，取第一个非 flag token（Set-Content f.txt -Value x）
        seg = _CMDLET_VALUE_RE.split(seg, maxsplit=1)[0]
        for t in seg.split():
            if t.startswith("-") or t.startswith("=") or t in ("|", "&&", ";"):
                continue
            p = _unquote_token(t)
            if p:
                out.append(p)
                break
    return out


def _posix_targets(command: str) -> list[str]:
    """POSIX 写命令：tee/touch 目标、curl -o/--output、wget -O、sed -i（跳过 -flag 参数）。"""
    out: list[str] = []
    # tee / touch：首参数可能带 -a/-t 等 flag，跳过
    for m in _re.finditer(r'\b(?P<cmd>tee|touch)\b(?P<seg>[^\r\n;|&]*)', command, _re.I):
        for t in m.group("seg").split():
            if t.startswith("-"):
                continue
            p = _unquote_token(t)
            if p:
                out.append(p)
                break
    # curl -o file / --output file
    for m in _re.finditer(r'\bcurl\b[^\r\n]*?(?<!\w)(?:-o|--output)\s+(?P<p>' + _PATH_TOKEN + r')', command, _re.I):
        out.append(_unquote_token(m.group("p")))
    # wget -O file
    for m in _re.finditer(r'\bwget\b[^\r\n]*?(?<!\w)-O\s+(?P<p>' + _PATH_TOKEN + r')', command, _re.I):
        out.append(_unquote_token(m.group("p")))
    # sed -i ... file（最后的位置参数为被改写文件）
    for m in _re.finditer(r'\bsed\s+-i\b(?P<seg>[^\r\n;|&]*)', command, _re.I):
        toks = [t for t in m.group("seg").split() if not t.startswith("-")]
        if toks:
            out.append(_unquote_token(toks[-1]))
    return out


def _inline_targets(command: str) -> list[str]:
    """内联脚本写文件：python open(..., 'w') / node writeFileSync(...)。"""
    out: list[str] = []
    for m in _re.finditer(r'\bopen\((?P<q>["\'])(?P<p>.*?)(?P=q)\s*,\s*["\']w', command, _re.I):
        out.append(m.group("p"))
    for m in _re.finditer(r'\bwriteFileSync\s*\(\s*["\'](?P<p>.*?)["\']', command, _re.I):
        out.append(m.group("p"))
    return out


def extract_shell_write_paths(command: str) -> list[str]:
    """从 shell 命令解析候选写盘路径（去引号、去重保序，不含工作区归一化）。

    覆盖常见"工具伪装"写法：重定向、PowerShell 写 cmdlet、POSIX 写命令、内联脚本。
    解析是启发式的：漏报只影响展示/回滚记录的完整性，不影响工具执行本身。
    """
    raw = _redirect_targets(command) + _cmdlet_targets(command) + _posix_targets(command) + _inline_targets(command)
    seen: set[str] = set()
    out: list[str] = []
    for p in raw:
        # plan-20261020-pts：含 $变量 的路径执行前无法展开，按工作区相对路径解析只会得出错误目标
        if p and p not in seen and _static_path(p):
            seen.add(p)
            out.append(p)
    return out


# ── 删除 / 移动类命令（plan-20261019-toolcard-v2）──
# 此前只识别「写」：模型用 rm / del / Remove-Item 清理临时文件时没有任何记录，
# 于是本轮新建的文件仍留在变更清单里（磁盘上却已经没有），之前就存在、被本轮删除的文件
# 则根本不会出现在清单里。这里补齐删除与「移走源文件」两类目标；识别是启发式的，
# 真正是否发生了变更仍由 agent_loop 对比执行前后的文件内容决定，识别多了不会误记。

_DELETE_WORDS = frozenset({"rm", "del", "erase", "rd", "rmdir", "unlink", "ri", "remove-item"})
_MOVE_WORDS = frozenset({"mv", "move", "move-item", "mi"})
_CD_WORDS = frozenset({"cd", "chdir", "pushd", "sl", "set-location"})
# 这些命令带 Windows 风格的 /s /q /f 开关（单字母），不能当成路径
_WIN_FLAG_WORDS = frozenset({"del", "erase", "rd", "rmdir", "move"})
_PS_VALUE_PARAMS = frozenset({"-include", "-exclude", "-filter", "-stream", "-credential"})
_PS_PATH_PARAMS = frozenset({"-path", "-literalpath"})
_TOKEN_RE = _re.compile(r'"((?:\\.|[^"\\])*)"|\'([^\']*)\'|(\S+)')
_REDIRECT_TOKEN_RE = _re.compile(r'^\d*[<>]')
_INLINE_DELETE_RES = (
    _re.compile(r'\bos\.(?:remove|unlink|rmdir)\(\s*[rRuUbBfF]*(?P<q>["\'])(?P<p>.*?)(?P=q)'),
    _re.compile(r'\bshutil\.rmtree\(\s*[rRuUbBfF]*(?P<q>["\'])(?P<p>.*?)(?P=q)'),
    _re.compile(r'\bPath\(\s*[rRuUbBfF]*(?P<q>["\'])(?P<p>.*?)(?P=q)\s*\)\.unlink'),
    _re.compile(r'\bfs\.(?:unlinkSync|rmSync|rmdirSync|unlink|rm|rmdir)\(\s*(?P<q>["\'`])(?P<p>.*?)(?P=q)'),
    # require('fs').unlinkSync('x') 这种不经变量的链式写法
    _re.compile(r'require\(\s*["\'](?:node:)?fs["\']\s*\)\s*\.\s*(?:unlinkSync|rmSync|rmdirSync|unlink|rm|rmdir)'
                r'\(\s*(?P<q>["\'`])(?P<p>.*?)(?P=q)'),
)
# 删除目录时最多展开多少个文件、哪些目录永不展开（巨型目录无法逐文件记录，也恢复不了）
_DIR_EXPAND_MAX_FILES = 300

# ── 打包 / 编译产物判定（plan-20261121-build-artifact-filter）──
# 背景：turn 3198 在 test1 执行 electron 打包后，1163 个 win-unpacked 下的文件进了变更清单，
# 变更清单接口因此每次要跑 1171 次行级 diff（实测两次调用间隔 58 秒），把事件循环占满、
# 连带 /api/providers 等请求排队超时。旧实现只有 _SCAN_SKIP_DIRS 一份「目录名精确匹配」名单，
# 既不含 electron-builder 的输出目录名，也只在两条扫描分支生效；_DIR_EXPAND_SKIP 更是另一份更窄的名单。
# 现在统一成一份判定：目录名 / 目录后缀 / 文件后缀三选一命中即视为产物，写入侧与读取侧共用。
_ARTIFACT_DIR_NAMES = frozenset({
    # 前端与 Node 构建
    "dist", "dist-electron", "build", "out", "output", "coverage",
    "release", "releases", "storybook-static",
    ".next", ".nuxt", ".output", ".svelte-kit", ".turbo", ".parcel-cache", ".cache",
    ".vite", ".rollup.cache",
    # Electron 打包（electron-builder 默认输出目录）
    "win-unpacked", "win-ia32-unpacked", "win-arm64-unpacked",
    "linux-unpacked", "linux-arm64-unpacked", "linux-armv7l-unpacked",
    "mac-arm64", "mac-universal", "mas-x64", "mas-arm64", "mas-universal",
    "app.asar.unpacked",
    # Java / .NET / Rust 编译产物
    "target", "obj", ".gradle",
    # Python 编译与缓存
    "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".tox", ".nox",
    # electron-builder 生成的图标缓存目录
    ".icon-ico",
})
# 依赖目录：与 node_modules 同类，装的是第三方产物而不是用户源码，同样不计入用户改动。
# （turn 3198 里 server/vendor/ms-playwright 的元数据文件就落在这里）
_DEPENDENCY_DIR_NAMES = frozenset({
    "node_modules", "vendor", "bower_components", ".pnpm-store", ".venv", "venv",
})
_NON_CHANGE_DIR_NAMES = _ARTIFACT_DIR_NAMES | _DEPENDENCY_DIR_NAMES
# 目录名后缀：任意 `*-unpacked`（electron-builder 的 arch 变体）与 Python 的 *.egg-info
_ARTIFACT_DIR_SUFFIXES = ("-unpacked", ".egg-info", ".dist-info")
# 文件名后缀：打包 / 编译直接产出的单文件。
# 含各平台二进制分发产物（安装包 / 包体），源码仓库里出现必然是构建产出或二进制依赖，
# 按用户确认的口径「产物一律不进」统一挡掉（turn 3198 的 test1/chatcoder-Setup-0.10.6.exe 就落在这里）。
_ARTIFACT_FILE_SUFFIXES = (
    ".asar", ".blockmap", ".pyc", ".pyo", ".class", ".tsbuildinfo",
    ".exe", ".msi", ".msix", ".dmg", ".appimage", ".deb", ".rpm", ".snap",
    ".nupkg", ".whl", ".jar", ".war",
)
# 文件名精确匹配：electron-updater 生成的更新清单（与源码里的普通 yml 区分开，不按后缀一刀切）
_ARTIFACT_FILE_NAMES = frozenset({"latest.yml", "latest-mac.yml", "latest-linux.yml"})

# 依赖与工具元数据目录：不遍历、也不计入改动
_SKIP_WALK_DIRS = frozenset({
    ".git", ".chatcoder", "__pycache__", ".idea", ".codegraph",
})
_DIR_EXPAND_SKIP = _SKIP_WALK_DIRS | _NON_CHANGE_DIR_NAMES


def _split_statements(command: str) -> list[str]:
    """按 ; | & 与换行切分语句（引号内的分隔符不切）。"""
    out: list[str] = []
    buf: list[str] = []
    quote = ""
    for ch in command:
        if quote:
            buf.append(ch)
            if ch == quote:
                quote = ""
        elif ch in ("'", '"'):
            quote = ch
            buf.append(ch)
        elif ch in (";", "|", "&", "\n", "\r"):
            out.append("".join(buf))
            buf = []
        else:
            buf.append(ch)
    out.append("".join(buf))
    return [s.strip() for s in out if s.strip()]


def _tokenize(stmt: str) -> list[str]:
    """按空白切词（引号内保持整体并去掉外层引号，不做反斜杠转义，Windows 路径原样保留）。"""
    out: list[str] = []
    for m in _TOKEN_RE.finditer(stmt):
        tok = m.group(1) if m.group(1) is not None else (m.group(2) if m.group(2) is not None else m.group(3))
        if tok:
            out.append(tok)
    return out


def _split_commas(token: str) -> list[str]:
    """PowerShell 的 a.txt,b.txt 列表写法。"""
    return [t.strip() for t in token.split(",") if t.strip()]


def _positional_args(args: list[str], *, win_flags: bool) -> list[str]:
    """从参数里取出路径：跳过 -flag / -Recurse / 值参数，认 -Path / -LiteralPath；`--` 之后全是路径。"""
    out: list[str] = []
    only_pos = False
    i = 0
    while i < len(args):
        a = args[i]
        low = a.lower()
        if only_pos:
            out.extend(_split_commas(a))
        elif a == "--":
            only_pos = True
        elif _REDIRECT_TOKEN_RE.match(a):
            pass  # 2>&1 之类的重定向残片
        elif low in _PS_PATH_PARAMS and i + 1 < len(args):
            out.extend(_split_commas(args[i + 1]))
            i += 1
        elif low in _PS_VALUE_PARAMS:
            i += 1  # 连同它的值一起跳过
        elif a.startswith("-") and len(a) > 1:
            pass
        elif win_flags and _re.fullmatch(r"/[A-Za-z]", a):
            pass
        else:
            out.extend(_split_commas(a))
        i += 1
    return out


def _command_head(token: str) -> str:
    """命令词归一：小写、去目录前缀（/bin/rm、C:\\Windows\\System32\\cmd.exe 之类）与 .exe 后缀。"""
    head = token.lower().replace("\\", "/").rsplit("/", 1)[-1]
    return head[:-4] if head.endswith(".exe") else head


def _delete_and_move_targets(command: str) -> tuple[list[str], list[str]]:
    """(被删除 / 被移走的源路径, 移动的目标路径)。含 rm / del / Remove-Item / git rm / mv / Move-Item。"""
    dels: list[str] = []
    dests: list[str] = []
    for stmt in _split_statements(command):
        toks = _tokenize(stmt)
        if not toks:
            continue
        head = _command_head(toks[0])
        args = toks[1:]
        if head == "git" and args and args[0].lower() == "rm":
            if "--cached" in args:
                continue  # 只移出索引，工作区文件还在
            dels.extend(_positional_args(args[1:], win_flags=False))
        elif head in _DELETE_WORDS:
            dels.extend(_positional_args(args, win_flags=head in _WIN_FLAG_WORDS or head in ("remove-item", "ri")))
        elif head in _MOVE_WORDS:
            pos = _positional_args(args, win_flags=True)
            if len(pos) >= 2:
                dels.extend(pos[:-1])
                dests.append(pos[-1])
                # 目标是已存在的目录时，文件落在「目录/原文件名」下
                for src in pos[:-1]:
                    name = src.replace("\\", "/").rstrip("/").rsplit("/", 1)[-1]
                    if name:
                        dests.append(pos[-1].rstrip("/\\") + "/" + name)
    return dels, dests


def _inline_delete_targets(command: str) -> list[str]:
    """内联脚本删文件：python os.remove / shutil.rmtree / Path.unlink、node fs.unlinkSync / rmSync。"""
    out: list[str] = []
    for rx in _INLINE_DELETE_RES:
        for m in rx.finditer(command):
            p = m.group("p")
            if p:
                out.append(p)
    return out


def extract_shell_delete_paths(command: str) -> list[str]:
    """从 shell 命令解析候选「被删除 / 被移走」的路径（去重保序，可能含通配符与目录，未做工作区归一化）。"""
    dels, _ = _delete_and_move_targets(command)
    seen: set[str] = set()
    out: list[str] = []
    for p in dels + _inline_delete_targets(command):
        if p and p not in seen:
            seen.add(p)
            out.append(p)
    return out


def extract_shell_move_dests(command: str) -> list[str]:
    """从 mv / Move-Item 解析移动的目标路径（新文件在这里出现）。"""
    _, dests = _delete_and_move_targets(command)
    return list(dict.fromkeys(p for p in dests if p))


def _cd_dirs(command: str) -> list[str]:
    """命令里出现过的 `cd 目录`——后续语句的相对路径可能相对于它们，候选里一并带上。"""
    out: list[str] = []
    for stmt in _split_statements(command):
        toks = _tokenize(stmt)
        if toks and _command_head(toks[0]) in _CD_WORDS:
            pos = [t for t in _positional_args(toks[1:], win_flags=True) if t not in ("-", "~")]
            if pos:
                out.append(pos[0])
    return list(dict.fromkeys(out))


def resolve_command_write_paths(tool_name: str, args: dict, workspace: str) -> list[str]:
    """非白名单写盘工具（terminal_exec 等）的候选变更路径（相对工作区，越界剔除）。

    plan-20261019-toolcard-v2：除「写」之外，还包含被删除 / 被移走的源路径、移动目标，
    通配符会就地展开（最多 300 个）；目录原样返回，由 expand_directory_targets 在执行前展开成文件。
    """
    if tool_name != "terminal_exec":
        return []
    command = str((args or {}).get("command") or "")
    if not command.strip():
        return []
    if not workspace:
        return []
    root = Path(workspace).resolve()
    cwd = str((args or {}).get("cwd") or "").strip()
    base = (root / cwd) if cwd else root
    # 候选基准目录：命令自身的 cwd，加上命令里 `cd x` 指向的目录（相对 cwd，越界的在下面被剔除）
    bases = [base]
    for d in _cd_dirs(command):
        try:
            dp = Path(d)
            bases.append(dp if dp.is_absolute() else (base / dp))
        except (OSError, ValueError):
            continue
    raws = (extract_shell_write_paths(command) + extract_shell_delete_paths(command)
            + extract_shell_move_dests(command))
    seen: set[str] = set()
    out: list[str] = []

    def _add(full: Path) -> None:
        try:
            rel = full.resolve().relative_to(root)
        except (OSError, ValueError):
            return
        rel_s = rel.as_posix()
        if rel_s and rel_s != "." and rel_s not in seen:
            seen.add(rel_s)
            out.append(rel_s)

    for raw in raws:
        if not raw:
            continue
        has_glob = any(c in raw for c in "*?[")
        for b in bases:
            try:
                p = Path(raw)
                if has_glob:
                    pattern = str(p if p.is_absolute() else (b / p))
                    for hit in _glob.glob(pattern, recursive=True)[:_DIR_EXPAND_MAX_FILES]:
                        _add(Path(hit))
                else:
                    _add(p if p.is_absolute() else (b / p))
            except (OSError, ValueError):
                continue
    return out


def expand_directory_targets(workspace: str, rels: list[str], max_files: int = _DIR_EXPAND_MAX_FILES) -> list[str]:
    """把候选路径里的目录展开成其中的文件（相对工作区）。必须在命令执行**之前**调用——
    执行后被删除的目录已经不存在，没法再列出文件。

    超过 max_files 个文件的目录整体不记录（逐文件记录与恢复都不现实）；.git / node_modules 等永不展开。
    """
    out: list[str] = []
    seen: set[str] = set()
    root = Path(workspace)
    for rel in rels:
        p = root / rel
        try:
            is_dir = p.is_dir()
        except OSError:
            is_dir = False
        if not is_dir:
            if rel not in seen:
                seen.add(rel)
                out.append(rel)
            continue
        if any(part in _DIR_EXPAND_SKIP for part in Path(rel).parts):
            continue
        found: list[str] = []
        too_many = False
        for dirpath, dirnames, filenames in os.walk(p):
            dirnames[:] = [d for d in dirnames if d not in _DIR_EXPAND_SKIP]
            for fn in filenames:
                found.append((Path(dirpath) / fn).relative_to(root).as_posix())
                if len(found) > max_files:
                    too_many = True
                    break
            if too_many:
                break
        if too_many:
            logger.info("[rollback] 目录 %s 文件过多（>%d），删除不逐个记录", rel, max_files)
            continue
        for f in found:
            if f not in seen:
                seen.add(f)
                out.append(f)
    return out
