"""回滚基础路径与磁盘操作，含写前写后指纹和三路合并。"""
from __future__ import annotations

import difflib
import hashlib
import logging
import os
import re as _re
import shutil
from pathlib import Path
from types import SimpleNamespace
from typing import Any, Sequence
from app.persistence.models.rollback import RollbackWrite



logger = logging.getLogger("app.services.rollback_service")

_MAX_GIT_TIMEOUT = 30
_CHECKPOINT_DIR = ".chatcoder/checkpoints"
_BINARY_SNIFF_BYTES = 8192  # 二进制判定采样字节数
# plan-20261019-diff: 超限文本生成展示窗口时最多读取的字节数（超过则只保留回滚备份，
# 不再为展示耗内存读全文）。默认回滚记录上限 1MB，8MB 足够覆盖常见的超大 md/日志。
_DIFF_TEXT_MAX_BYTES = 8 * 1024 * 1024
# 展示窗口本身的字符上限：窗口只服务 UI diff 渲染，超出部分对用户也不可读。
_MAX_DIFF_WINDOW_CHARS = 200_000

# 文件文本类型（plan-20261019-diff）：超限文本不再与真二进制混为一谈——
# 前者仍可生成 diff 与 +N -M，只是全文不落库（回滚走 checkpoint）。
FILE_KIND_TEXT = "text"
FILE_KIND_BINARY = "binary"
FILE_KIND_OVERSIZE = "oversize"
FILE_KIND_UNKNOWN = "unknown"

# 写盘工具集合：这些工具会改写工作区文件，回滚时只恢复这些文件（绝不全局 git 回滚）
_WRITE_TOOLS = ("fs_write", "editor_apply_diff", "multi_file_edit")

# ── 写盘操作类型与内容指纹（plan-20261019-toolcard-v2）──
#
# 变更清单与撤销都要回答两个问题：「这个文件在本轮开始前存在吗」「本轮结束时还在吗」。
# 文本记录靠 old_content / new_content 是否为 None 勉强能答，但：
#  · 二进制 / 超限文本不存全文，新建与删除无从区分；
#  · 「新建 → 删除」序列里，删除那条的 old_content 有值，旧逻辑据此把「本轮新建的文件」误判成「之前就存在」。
# 因此每条新记录显式带上 op（create / modify / delete），并附写后字节指纹 after_hash，
# 供撤销 / 回滚前精确判断「本轮之后文件有没有被改过」。旧记录没有这两个字段，按内容推断（见 rec_*）。

OP_CREATE = "create"
OP_MODIFY = "modify"
OP_DELETE = "delete"
# 超过此大小不计算指纹（读全文太贵）：严格校验对这类文件退回文本比较 / 跳过
_DIGEST_MAX_BYTES = 64 * 1024 * 1024
# 写前备份的单文件上限：更大的文件不复制（删除后无法恢复，宁可不记录也不拖慢命令）
_CKPT_MAX_BYTES = 128 * 1024 * 1024


def write_path_key(path: str) -> str:
    """写盘路径的规范形式：统一分隔符、去掉 `./` 前缀与重复斜杠。

    plan-20261020-path-dedupe：模型写同一个文件时，路径参数有时用 `clinic\\docs\\a.md`、
    有时用 `clinic/docs/a.md`——记录里成了两个字符串，按 path 分组就会把同一文件
    展示成两行（变更卡片与右侧「产物」各出现一次）。这里只做写法归一，
    不解析 `..`、不改大小写（Linux 工作区里 `A.md` 与 `a.md` 可能是两个文件）。
    """
    s = (path or "").replace("\\", "/").strip()
    while s.startswith("./"):
        s = s[2:]
    s = _re.sub(r"/{2,}", "/", s)
    return s.rstrip("/")


def round_turn_ids(turn_id: int, extra_turn_ids: Sequence[int] | None = None) -> list[int]:
    """整轮口径的 turn id 列表：基底轮 + 并入的续跑轮（plan-20261026-round-changes）。

    续跑轮（工作流 / 子代理 / 后台命令完成唤醒、目标续跑）在前端并入上一轮展示，
    变更卡、diff 与撤销都按这一组聚合；后端不做「哪些轮该合并」的判定，由调用方
    （前端轮次合并结果）传入整轮 id。返回去重后的升序列表，首项即基底轮。
    """
    ids: set[int] = {int(turn_id)}
    for raw in extra_turn_ids or ():
        try:
            ids.add(int(raw))
        except (TypeError, ValueError):
            continue
    return sorted(ids)


def path_exists(workspace: str, rel: str) -> bool:
    """工作区内该路径是否是一个存在的文件（目录不算）。"""
    try:
        return _fs_path(workspace, rel).is_file()
    except OSError:
        return False


def file_digest(workspace: str, rel: str) -> str | None:
    """文件字节的 sha1；文件不存在 / 过大 / 读取失败返回 None。"""
    try:
        p = _fs_path(workspace, rel)
        if not p.is_file() or p.stat().st_size > _DIGEST_MAX_BYTES:
            return None
        h = hashlib.sha1()
        with open(p, "rb") as f:
            for chunk in iter(lambda: f.read(1024 * 1024), b""):
                h.update(chunk)
        return h.hexdigest()
    except OSError:
        return None


def write_op(existed_before: bool, exists_after: bool) -> str | None:
    """由写前 / 写后是否存在推出操作类型；前后都不存在（没有发生任何事）返回 None。"""
    if exists_after:
        return OP_MODIFY if existed_before else OP_CREATE
    return OP_DELETE if existed_before else None


def rec_existed_before(rec: Any) -> bool:
    """这条写盘记录写之前，文件是否存在。旧记录（无 op）按内容推断。"""
    op = getattr(rec, "op", None)
    if op == OP_CREATE:
        return False
    if op in (OP_MODIFY, OP_DELETE):
        return True
    if rec.old_content is not None or getattr(rec, "diff_before", None):
        return True
    # 旧的二进制记录不存任何内容，无从判断：按「已存在」处理，沿用此前的「修改」口径
    return bool(getattr(rec, "binary", False))


def rec_exists_after(rec: Any) -> bool | None:
    """这条写盘记录写完之后，文件是否还在。None = 旧记录没存写后内容，调用方需读磁盘兜底。"""
    op = getattr(rec, "op", None)
    if op in (OP_CREATE, OP_MODIFY):
        return True
    if op == OP_DELETE:
        return False
    if rec.new_content is not None or getattr(rec, "diff_after", None):
        return True
    if getattr(rec, "binary", False):
        return True
    # 写前有内容、写后内容为空：这一次写盘把文件删掉了（plan-20261018-turn-changes 的口径）
    return False if rec.old_content is not None else None


def discard_checkpoint(ckpt_path: str | None) -> None:
    """删除一份没有被登记的写前备份（命令并未真正改动该文件时，避免备份目录里堆满孤儿文件）。"""
    if not ckpt_path:
        return
    try:
        Path(ckpt_path).unlink(missing_ok=True)
    except OSError:
        pass

# ── 文件读写（工作区相对路径）──

def _is_safe_rel_path(p: str) -> bool:
    """路径安全校验：仅接受工作区内相对路径，拒绝绝对路径与 .. 逃逸。"""
    norm = p.replace("\\", "/")
    if not norm or norm.startswith("/") or _re.match(r"^[A-Za-z]:", norm):
        return False
    parts = norm.split("/")
    return ".." not in parts and "." not in parts and parts[0] != ""


def _fs_path(workspace: str, rel: str) -> Path:
    p = Path(rel)
    return p if p.is_absolute() else Path(workspace) / rel


def normalize_workspace_path(workspace: str, raw: str) -> str | None:
    """把写盘路径参数规范为工作区相对路径（绝对路径转相对；越界返回 None）。"""
    if not raw:
        return None
    try:
        root = Path(workspace).resolve()
        p = Path(raw)
        full = p.resolve() if p.is_absolute() else (root / p).resolve()
        rel = full.relative_to(root)
    except (OSError, ValueError):
        return None
    return rel.as_posix()


def _workspace_path_key(workspace: str, raw: str) -> str:
    """plan-20261109-rollback-grouped-fix：历史绝对路径与相对路径必须指向同一文件。"""
    rel = normalize_workspace_path(workspace, raw) if workspace else None
    if rel is None or not _is_safe_rel_path(rel):
        return write_path_key(raw)
    return os.path.normcase(rel).replace("\\", "/")


def _workspace_writes(workspace: str, writes: list[RollbackWrite]) -> list[RollbackWrite]:
    # plan-20261109-rollback-grouped-fix：只投影路径，避免读预览时改动历史 ORM 记录。
    return [SimpleNamespace(**{
        **{column.key: getattr(rec, column.key) for column in RollbackWrite.__table__.columns},
        "path": _workspace_path_key(workspace, rec.path),
    }) for rec in writes]

def _write_file_text(workspace: str, rel: str, content: str) -> bool:
    try:
        p = _fs_path(workspace, rel)
        p.parent.mkdir(parents=True, exist_ok=True)
        p.write_text(content, encoding="utf-8")
        return True
    except OSError as e:
        logger.warning("[rollback] 写入文件失败 %s: %s", rel, e)
        return False


def _delete_file(workspace: str, rel: str) -> bool:
    try:
        p = _fs_path(workspace, rel)
        if not p.exists():
            return True
        if p.is_dir():
            shutil.rmtree(p, ignore_errors=True)
        else:
            p.unlink()
        return True
    except OSError as e:
        logger.warning("[rollback] 删除文件失败 %s: %s", rel, e)
        return False


# ── 三路合并（精确回滚核心，v9）──

def _merge3(base: str, theirs: str, ours: str) -> tuple[str, bool]:
    """三路合并：在 base（AI 写盘前）上保留用户改动（ours 相对 theirs 的差异）。

    即"只撤销 AI 引入的改动、保留用户手动改动"：
    - base  = AI 写盘前文件内容
    - theirs = AI 写盘后文件内容
    - ours  = 当前文件内容（= AI 写盘后 + 用户手动改动）

    返回 (merged, conflict)。conflict=True 表示用户改动与 AI 改动重叠
    （用户直接修改了 AI 新增/替换的行），无法安全合并——调用方应跳过该文件
    并提示用户，绝不覆盖用户改动。
    """
    b = base.splitlines(keepends=True)
    t = theirs.splitlines(keepends=True)
    o = ours.splitlines(keepends=True)
    if t == o:
        return base, False  # 无用户改动，直接恢复 base
    if b == t:
        return ours, False  # AI 未实际改动，无需回滚

    # AI 映射：theirs 行 -> base 行（为 AI 保留的行）；AI 新增行的 base 锚点
    t2b: dict[int, int] = {}
    ai_new_anchor: dict[int, int] = {}  # AI 新增行: theirs idx -> base 锚点。
    ai_del_base: set[int] = set()       # 为 AI 纯删除的 base 行（回滚恢复用）
    ai_del_contents: set[str] = set()   # AI 删除的 base 行内容（用于用户重复恢复去重）
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, b, t, autojunk=False).get_opcodes():
        if tag == "equal":
            for k in range(i2 - i1):
                t2b[j1 + k] = i1 + k
        elif tag == "replace":
            for j in range(j1, j2):
                ai_new_anchor[j] = i1
        elif tag == "delete":
            ai_del_base.update(range(i1, i2))
            ai_del_contents.update(b[i1:i2])
        elif tag == "insert":
            for j in range(j1, j2):
                ai_new_anchor[j] = i1

    # 用户改动：theirs -> ours。插入锚点映射到 base 行索引（在该行前插入）。
    def _user_anchor(t_idx: int) -> int | None:
        if t_idx in t2b:
            return t2b[t_idx]
        if t_idx in ai_new_anchor:
            return ai_new_anchor[t_idx]
        if t_idx == 0:
            return 0
        if t_idx >= len(t):
            return len(b)
        return None

    user_del: set[int] = set()          # 用户删除的 theirs 行
    insert_at: dict[int, list[str]] = {}  # base 锚点 -> 用户插入的行
    for tag, i1, i2, j1, j2 in difflib.SequenceMatcher(None, t, o, autojunk=False).get_opcodes():
        if tag == "equal":
            continue
        if tag == "delete":
            user_del.update(range(i1, i2))
        elif tag == "insert":
            anchor = _user_anchor(i1)
            if anchor is None:
                return ours, True
            ins = o[j1:j2]
            # 用户"重复恢复" AI 删除的行：回滚后会恢复该行，跳过冗余插入
            if len(ins) == 1 and ins[0] in ai_del_contents:
                continue
            insert_at.setdefault(anchor, []).extend(ins)
        elif tag == "replace":
            # 用户直接修改了 AI 新增的行 -> 无法安全合并，标记冲突
            for k in range(i1, i2):
                if k in ai_new_anchor:
                    return ours, True
            user_del.update(range(i1, i2))
            anchor = _user_anchor(i1)
            if anchor is None:
                return ours, True
            ins = o[j1:j2]
            if len(ins) == 1 and ins[0] in ai_del_contents:
                continue
            insert_at.setdefault(anchor, []).extend(ins)

    user_del_base = {t2b[j] for j in user_del if j in t2b}
    result: list[str] = []
    for i in range(len(b) + 1):
        if i in insert_at:
            result.extend(insert_at[i])
        if i < len(b):
            if i in user_del_base:
                continue
            result.append(b[i])
    return "".join(result), False
