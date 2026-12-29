"""工作区文件枚举、执行前后差异与构建产物过滤。"""
from __future__ import annotations

import asyncio
import hashlib
import os
import re as _re
from pathlib import Path

from .rollback_files import (
    _fs_path,
    write_path_key,
)
from .rollback_targets import (
    _ARTIFACT_DIR_SUFFIXES,
    _ARTIFACT_FILE_NAMES,
    _ARTIFACT_FILE_SUFFIXES,
    _NON_CHANGE_DIR_NAMES,
    _SKIP_WALK_DIRS,
    _cd_dirs,
    _split_statements,
    _tokenize,
)


# ── 非写盘工具工作区快照比对与脚本预分析（plan-20261120-non-tool-capture）──
# 命令行 / Python / Node / 构建工具等生成或修改文件时，路径未必直接写在命令文本中
# （如 `python gen.py` 内部调用 openpyxl 保存 `.xlsx`）。执行前后做轻量 stat 比对，
# 结合脚本字面量预提取与小工作区写前缓存，捕获全部真实变更并支持撤销。

# 工作区 stat 遍历要跳过的目录：依赖 / 元数据目录 + 全部打包编译产物（名单见 _ARTIFACT_DIR_NAMES）。
# 遍历时跳过只是省时间；真正的「不计入变更」由 is_artifact_path 在写入与读取两侧兜底。
_SCAN_SKIP_DIRS = _SKIP_WALK_DIRS | _NON_CHANGE_DIR_NAMES
_SCAN_SKIP_SUFFIXES = (".pyc", ".pyo", ".tsbuildinfo")
_SCAN_MAX_FILES = 50_000
# 变更清单单轮最多返回多少条：产物已被 is_artifact_path 挡掉，这里只防「未预见的产物目录」再次打爆读侧
_CHANGES_MAX_ITEMS = 2000
# 常规打包 / 编译命令：命中即认为本次调用的产出全是产物，整批不登记（plan-20261121-build-artifact-filter）
_BUILD_COMMAND_RE = _re.compile(
    r"(?:^|[\s;&|(\"'`\\/])(?:"
    r"npm\s+(?:run\s+)?(?:build|dist|package)(?::[\w.-]+)?"
    r"|(?:pnpm|yarn|bun)(?:\s+run)?\s+(?:build|dist|package)(?::[\w.-]+)?"
    r"|npx\s+electron-builder|electron-builder"
    r"|vite\s+build|next\s+build|nuxt\s+(?:build|generate)"
    r"|tsc\s+(?:-b|--build)|webpack|rollup\s+-c|turbo\s+(?:run\s+)?build"
    r"|pyinstaller|python3?\s+-m\s+build|poetry\s+build|uv\s+build"
    r"|mvnw?\s+(?:package|install|compile|verify|deploy)"
    r"|gradlew?\s+(?:build|assemble|package)"
    r"|dotnet\s+(?:build|publish|pack)"
    r"|go\s+build|cargo\s+build|make(?:\s|$)|docker\s+build"
    r"|build-release\.ps1|build\.ps1|build\.sh"
    r")",
    _re.IGNORECASE,
)
_SCRIPT_SUFFIXES = frozenset({".py", ".js", ".mjs", ".cjs", ".ts", ".ps1", ".sh", ".bat", ".cmd"})
_SCRIPT_READ_MAX_BYTES = 256 * 1024
_SCRIPT_LITERAL_RE = _re.compile(r'["\']([^"\'\r\n]{1,240})["\']')
_PRE_BYTES_MAX_FILES = 200
_PRE_BYTES_MAX_TOTAL = 10 * 1024 * 1024
_PRE_BYTES_MAX_SINGLE = 2 * 1024 * 1024


def _is_skipped_scan_file(name: str) -> bool:
    """跳过字节码与 Office 临时锁文件，避免把运行期副产物误当成用户产物。"""
    low = name.lower()
    return name.startswith("~$") or low.endswith(_SCAN_SKIP_SUFFIXES)


def _is_artifact_dir(name: str) -> bool:
    low = name.lower()
    return low in _NON_CHANGE_DIR_NAMES or low.endswith(_ARTIFACT_DIR_SUFFIXES)


def is_artifact_path(rel: str) -> bool:
    """相对路径是否属于打包 / 编译产物（plan-20261121-build-artifact-filter）。

    口径（用户确认）：产物一律不进变更卡。只看路径本身，不读磁盘、不依赖 git ignore：
    任一层目录名命中产物名单，或目录名 / 文件名命中产物后缀，即视为产物。
    """
    key = write_path_key(rel)
    if not key:
        return False
    parts = [p for p in key.split("/") if p]
    if not parts:
        return False
    for d in parts[:-1]:
        if _is_artifact_dir(d):
            return True
    name = parts[-1].lower()
    return name in _ARTIFACT_FILE_NAMES or name.endswith(_ARTIFACT_FILE_SUFFIXES)


def is_build_command(command: str) -> bool:
    """命令文本是否属于常规打包 / 编译命令（命中后本次调用的产出整批不登记）。"""
    if not command:
        return False
    return bool(_BUILD_COMMAND_RE.search(command))


def scan_workspace_stat(
    workspace: str,
    *,
    max_files: int = _SCAN_MAX_FILES,
) -> tuple[dict[str, tuple[int, int]], int, bool]:
    """轻量遍历工作区文件元数据，返回 (rel -> (mtime_ns, size), total_bytes, truncated)。"""
    stats: dict[str, tuple[int, int]] = {}
    total_bytes = 0
    truncated = False
    if not workspace:
        return stats, 0, False
    root = Path(workspace)
    if not root.is_dir():
        return stats, 0, False
    stack: list[tuple[str, str]] = [(str(root), "")]
    while stack:
        cur_dir, rel_prefix = stack.pop()
        try:
            with os.scandir(cur_dir) as it:
                for entry in it:
                    name = entry.name
                    try:
                        if entry.is_dir(follow_symlinks=False):
                            if name in _SCAN_SKIP_DIRS:
                                continue
                            next_rel = f"{rel_prefix}/{name}" if rel_prefix else name
                            stack.append((entry.path, next_rel))
                        elif entry.is_file(follow_symlinks=False):
                            if _is_skipped_scan_file(name):
                                continue
                            st = entry.stat(follow_symlinks=False)
                            rel = write_path_key(f"{rel_prefix}/{name}" if rel_prefix else name)
                            if rel:
                                stats[rel] = (int(st.st_mtime_ns), int(st.st_size))
                                total_bytes += int(st.st_size)
                                if len(stats) >= max_files:
                                    truncated = True
                                    return stats, total_bytes, True
                    except OSError:
                        continue
        except OSError:
            continue
    return stats, total_bytes, truncated


def diff_workspace_scans(
    pre: dict[str, tuple[int, int]],
    post: dict[str, tuple[int, int]],
) -> list[str]:
    """对比两次 scan_workspace_stat 结果，返回新增 / 元数据变化 / 被删的相对路径。"""
    changed: list[str] = []
    for rel, meta in post.items():
        if pre.get(rel) != meta:
            changed.append(rel)
    for rel in pre:
        if rel not in post:
            changed.append(rel)
    changed.sort()
    return changed


def extract_script_candidate_paths(
    command: str,
    workspace: str,
    cwd: str = "",
    *,
    max_candidates: int = 100,
) -> list[str]:
    """从命令直接调用的本地脚本中提取工作区内已存在的文件路径，供执行前取写前备份。"""
    if not command or not workspace:
        return []
    root = Path(workspace).resolve()
    base = (root / cwd) if cwd else root
    bases = [base]
    for d in _cd_dirs(command):
        try:
            dp = Path(d)
            bases.append(dp if dp.is_absolute() else (base / dp))
        except (OSError, ValueError):
            continue

    scripts: list[Path] = []
    seen_scripts: set[Path] = set()
    for stmt in _split_statements(command):
        for tok in _tokenize(stmt):
            if tok.startswith("-"):
                continue
            low = tok.lower()
            if not any(low.endswith(ext) for ext in _SCRIPT_SUFFIXES):
                continue
            for b in bases:
                try:
                    p = Path(tok)
                    full = (p if p.is_absolute() else (b / p)).resolve()
                    if full.is_relative_to(root) and full.is_file() and full not in seen_scripts:
                        seen_scripts.add(full)
                        scripts.append(full)
                except (OSError, ValueError):
                    continue

    out: list[str] = []
    seen_out: set[str] = set()
    for sp in scripts:
        try:
            if sp.stat().st_size > _SCRIPT_READ_MAX_BYTES:
                continue
            text = sp.read_text(encoding="utf-8", errors="replace")
        except OSError:
            continue
        search_bases = [sp.parent, base, root]
        for m in _SCRIPT_LITERAL_RE.finditer(text):
            lit = m.group(1).strip()
            if not lit or "://" in lit or any(c in lit for c in "\0\r\n*?[]"):
                continue
            for sb in search_bases:
                try:
                    lp = Path(lit)
                    cand = (lp if lp.is_absolute() else (sb / lp)).resolve()
                    rel = cand.relative_to(root)
                    if any(part in _SCAN_SKIP_DIRS for part in rel.parts):
                        continue
                    if cand.is_file():
                        rel_s = write_path_key(rel.as_posix())
                        if rel_s and rel_s not in seen_out:
                            seen_out.add(rel_s)
                            out.append(rel_s)
                            if len(out) >= max_candidates:
                                return out
                        break
                except (OSError, ValueError):
                    continue
    return out


def bytes_digest(data: bytes) -> str:
    """内存字节的 sha1 指纹，与 file_digest 口径完全一致。"""
    return hashlib.sha1(data).hexdigest()


def capture_pre_bytes(
    workspace: str,
    stats: dict[str, tuple[int, int]],
    *,
    max_files: int = _PRE_BYTES_MAX_FILES,
    max_total_bytes: int = _PRE_BYTES_MAX_TOTAL,
    max_single_bytes: int = _PRE_BYTES_MAX_SINGLE,
    skip_paths: set[str] | None = None,
) -> dict[str, bytes]:
    """小工作区执行前轻量内存备份：仅在文件数与总大小均在阈值内时缓存既有文件字节。"""
    if not workspace or not stats or len(stats) > max_files:
        return {}
    total = sum(sz for _, sz in stats.values())
    if total > max_total_bytes:
        return {}
    out: dict[str, bytes] = {}
    used = 0
    skip = skip_paths or set()
    for rel, (_, sz) in stats.items():
        if sz > max_single_bytes or rel in skip:
            continue
        if used + sz > max_total_bytes:
            break
        try:
            p = _fs_path(workspace, rel)
            if p.is_file():
                data = p.read_bytes()
                out[rel] = data
                used += len(data)
        except OSError:
            continue
    return out


async def capture_git_dirty_set(workspace: str) -> set[str] | None:
    """获取命令执行前 Git 工作区未干净路径集合；非 Git 仓库或失败返回 None。"""
    if not workspace or not (Path(workspace) / ".git").exists():
        return None
    try:
        proc = await asyncio.create_subprocess_exec(
            "git", "status", "--porcelain", "-z", "-uall",
            cwd=workspace,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=5)
        if proc.returncode != 0:
            return None
        dirty: set[str] = set()
        tokens = stdout.split(b"\x00")
        i = 0
        while i < len(tokens):
            tok = tokens[i]
            if len(tok) >= 4:
                status = tok[:2].decode("ascii", errors="ignore")
                path_b = tok[3:]
                path_s = write_path_key(path_b.decode("utf-8", errors="replace"))
                if path_s:
                    dirty.add(path_s)
                if "R" in status or "C" in status:
                    i += 1
                    if i < len(tokens):
                        orig_s = write_path_key(tokens[i].decode("utf-8", errors="replace"))
                        if orig_s:
                            dirty.add(orig_s)
            i += 1
        return dirty
    except (asyncio.TimeoutError, OSError):
        return None


async def recover_git_index_bytes(workspace: str, rel_path: str) -> bytes | None:
    """从 Git 暂存区（:0:<path>）取回干净文件在命令执行前的原始字节。"""
    if not workspace or not rel_path:
        return None
    rel_posix = write_path_key(rel_path)
    try:
        proc = await asyncio.create_subprocess_exec(
            "git", "show", f":0:{rel_posix}",
            cwd=workspace,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        stdout, _ = await asyncio.wait_for(proc.communicate(), timeout=5)
        return stdout if proc.returncode == 0 else None
    except (asyncio.TimeoutError, OSError):
        return None
