"""基于工作区当前盘面的回滚规划与失败还原。"""
from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Callable
from app.persistence.models.rollback import RollbackWrite, TurnSnapshot

from .rollback_files import (
    OP_CREATE,
    _fs_path,
    _is_safe_rel_path,
    _merge3,
    _workspace_writes,
    file_digest,
    logger,
    normalize_workspace_path,
    path_exists,
    rec_existed_before,
    rec_exists_after,
    write_path_key,
)
from .rollback_checkpoints import (
    _checkpoint_for_path,
    restore_checkpoint,
)


# ── 回滚规划与原子应用（plan-20261017-goal12 项 3）─────────────────────────────
#
# 旧实现逐条记录「读盘 → 三路合并 → 写盘」，问题有三：
#   1. 同一文件被多个 turn 连续改写时，预览按记录各自读取当前盘面，前后步骤互相看不见，
#      会把可安全回滚的文件误判为冲突；
#   2. 写盘逐个进行，中途失败会留下半回滚的工作区，且消息已软删、快照已标记；
#   3. 文本读写用 errors=replace + 平台换行，GBK 文件、LF 文件经回滚会被改坏。
# 现在：先在内存里按「倒序撤销」模拟整段写盘序列（同一文件的中间状态逐步推进），得到每个文件的
# 最终内容与冲突清单；预览与真正回滚共用这一份规划；应用时备份原始字节、任一步失败则整体还原。

@dataclass
class _Step:
    """一条写盘记录在回滚序列中的结果（未落盘）。"""
    path: str
    turn_id: int
    action: str  # "restore" | "delete" | "noop"
    conflict: bool = False
    reason: str | None = None


@dataclass
class _FinalOp:
    """某文件的最终改写动作（只记录终态，同一文件多步只落一次）。"""
    kind: str  # "write" | "delete" | "ckpt"
    text: str | None = None          # write：LF 归一后的最终文本
    tf: Any = None                   # write：原文件的编码 / BOM / 换行（text_edit.TextFile），写回时沿用
    ckpt: str | None = None          # ckpt：二进制文件的写盘前备份路径


@dataclass
class RollbackPlan:
    workspace: str
    steps: list[_Step] = field(default_factory=list)
    finals: dict[str, _FinalOp] = field(default_factory=dict)
    # path -> 规划时磁盘上的当前文本（预览的 before；不存在为 None）
    disk: dict[str, str | None] = field(default_factory=dict)

    @property
    def conflicts(self) -> list[_Step]:
        return [s for s in self.steps if s.conflict]


_BIN_STATE = object()  # 虚拟盘面：该文件已被二进制备份恢复，后续文本步骤无法安全合并

def _read_disk_text(workspace: str, rel: str) -> tuple[str | None, Any]:
    """读取工作区文件为 LF 归一文本 + 原编码元信息。不存在 / 非文件 / 读取失败返回 (None, None)。"""
    from .rollback_service import _text_codec

    p = _fs_path(workspace, rel)
    try:
        if not p.is_file():
            return None, None
        raw = p.read_bytes()
    except OSError:
        return None, None
    tf = _text_codec().decode_bytes(raw, strict=False)
    return tf.text, tf


# plan-20261019-toolcard-v2：撤销 / 回滚被拒绝时对用户说明的原因。
_REASON_MODIFIED = "文件在本轮结束后被修改过，撤销会覆盖后续改动"
_REASON_DELETED = "文件在本轮之后已被删除，无法恢复到本轮之前的状态"
_REASON_RECREATED = "本轮删除了该文件，之后它又被重新创建（或恢复）了，撤销会覆盖现有文件"
_REASON_CHAIN = "文件在相邻两轮或同轮修改之间发生变化，无法安全撤销"
_REASON_NO_BACKUP = "缺少写盘前备份，无法恢复该文件"
_REASON_UNVERIFIED = "变更记录不完整，无法校验文件状态"


def _state_mismatch_reason(workspace: str, rec: RollbackWrite) -> str | None:
    """磁盘上的文件是否仍是这条记录写完之后的样子；不是就返回原因（有人在这之后动过它）。

    优先比对写后字节指纹（不受 GBK / BOM / 换行归一化影响）；旧记录没有指纹时，
    文本记录退回文本比较（与记录时同一读取口径）；无法核验的二进制旧记录保守跳过。
    """
    from .rollback_service import _read_file_text

    rel = rec.path
    exists = path_exists(workspace, rel)
    if rec_exists_after(rec) is False:
        return _REASON_RECREATED if exists else None
    if not exists:
        return _REASON_DELETED
    digest = getattr(rec, "after_hash", None)
    if digest:
        cur = file_digest(workspace, rel)
        return _REASON_UNVERIFIED if cur is None else (_REASON_MODIFIED if cur != digest else None)
    if not getattr(rec, "binary", False) and rec.new_content is not None:
        cur_text = _read_file_text(workspace, rel)
        if cur_text is not None and cur_text != rec.new_content:
            return _REASON_MODIFIED
        if cur_text is None:
            return _REASON_UNVERIFIED
    elif getattr(rec, "binary", False):
        return _REASON_UNVERIFIED
    return None


def _chain_gap_reason(workspace: str, prev_last: RollbackWrite, next_first: RollbackWrite,
                      next_ckpt: str | None) -> str | None:
    """相邻两轮的衔接校验：后一轮写之前的状态，必须等于前一轮写完之后的状态。
    只在回滚多轮（同一文件被连续几轮改写）时才会用到。"""
    prev_absent = rec_exists_after(prev_last) is False
    next_absent = not rec_existed_before(next_first)
    if prev_absent != next_absent:
        return _REASON_CHAIN
    if prev_absent:
        return None
    digest = getattr(prev_last, "after_hash", None)
    if digest and next_ckpt:
        ck_digest = file_digest(workspace, next_ckpt)
        if ck_digest is not None:
            return _REASON_CHAIN if ck_digest != digest else None
    # plan-20261120-non-tool-capture：同轮连续多次写同一文件（next_ckpt 为 None）时，
    # 通过后一次写入前的 before_hash 与前一次的 after_hash 比对验证修改链衔接。
    before_digest = getattr(next_first, "before_hash", None)
    if digest and before_digest:
        return _REASON_CHAIN if before_digest != digest else None
    # plan-20261107-rollback-audit：旧文本记录未登记 checkpoint 时也必须校验衔接，不能跨过用户手改。
    if not prev_last.binary and not next_first.binary:
        if prev_last.new_content is not None and next_first.old_content is not None:
            return _REASON_CHAIN if prev_last.new_content != next_first.old_content else None
    return _REASON_UNVERIFIED


def _plan_path_grouped(plan: RollbackPlan, workspace: str, rel: str, recs: list[RollbackWrite],
                       ckpt_for: Callable[[RollbackWrite], str | None], *, strict: bool) -> None:
    """新格式记录（带 op）的单文件规划：校验「最新状态未被动过」后，直接还原到最早一轮写之前的状态。

    与逐条三路合并不同，这里不依赖对文本的反向推演，因此 GBK / BOM / 换行 / 二进制都按字节还原：
      · 最早一轮写之前文件不存在 → 删除它；
      · 否则从该轮首次写盘前的备份（checkpoint）按字节恢复，没有备份时文本记录退回写前文本。
    """
    groups: list[list[RollbackWrite]] = []
    for rec in recs:
        if groups and groups[-1][0].turn_id == rec.turn_id:
            groups[-1].append(rec)
        else:
            groups.append([rec])
    # 二进制 / 超限文件不读全文（预览也用不到），避免为一次规划把大文件整个读进内存
    if any(getattr(r, "binary", False) for r in recs):
        disk_text, tf = None, None
    else:
        disk_text, tf = _read_disk_text(workspace, rel)
    plan.disk.setdefault(rel, disk_text)
    latest = groups[-1][-1]
    first = groups[0][0]
    if strict:
        reason = _state_mismatch_reason(workspace, latest)
        if reason:
            plan.steps.append(_Step(rel, latest.turn_id, "noop", True, reason))
            return
    ckpts = [None if g[0].op == OP_CREATE else ckpt_for(g[0]) for g in groups]
    if strict:
        for i in range(len(groups) - 1, 0, -1):
            reason = _chain_gap_reason(workspace, groups[i - 1][-1], groups[i][0], ckpts[i])
            if reason:
                plan.steps.append(_Step(rel, groups[i][0].turn_id, "noop", True, reason))
                return
        for group in groups:
            for prev, following in zip(group, group[1:]):
                reason = _chain_gap_reason(workspace, prev, following, None)
                if reason:
                    plan.steps.append(_Step(rel, following.turn_id, "noop", True, reason))
                    return
    if first.op == OP_CREATE:
        if path_exists(workspace, rel):
            plan.finals[rel] = _FinalOp(kind="delete")
            plan.steps.append(_Step(rel, first.turn_id, "delete"))
        else:
            plan.steps.append(_Step(rel, first.turn_id, "noop"))
        return
    ck = ckpts[0]
    if ck and _fs_path(workspace, ck).is_file():
        plan.finals[rel] = _FinalOp(kind="ckpt", ckpt=ck, text=None if first.binary else first.old_content)
        plan.steps.append(_Step(rel, first.turn_id, "restore"))
        return
    if not first.binary and first.old_content is not None:
        plan.finals[rel] = _FinalOp(kind="write", text=first.old_content, tf=tf)
        plan.steps.append(_Step(rel, first.turn_id, "restore"))
        return
    plan.steps.append(_Step(rel, first.turn_id, "noop", True, _REASON_NO_BACKUP))


def _plan_path_legacy(plan: RollbackPlan, workspace: str, rel: str, recs: list[RollbackWrite],
                      ckpt_for: Callable[[RollbackWrite], str | None], *, strict: bool) -> None:
    """旧格式记录（无 op）的单文件规划：按倒序（最后写入先撤销）逐条模拟，沿用三路合并。

    虚拟盘面 `virt` 记录文件在前序步骤之后的内容，使同一文件的多次改写能逐步推进；
    冲突步骤不推进盘面（保持用户手动改动），后续步骤基于真实盘面继续判断。
    strict 时先校验最新一条记录：磁盘不再是它写完的样子即整文件冲突，不进入三路合并。
    """
    virt: dict[str, object] = {}
    tfs: dict[str, Any] = {}
    # plan-20261107-rollback-audit：混合格式与旧二进制记录同样不能绕过修改链校验。
    if strict:
        for prev, following in zip(recs, recs[1:]):
            ckpt = ckpt_for(following) if prev.turn_id != following.turn_id else None
            reason = _chain_gap_reason(workspace, prev, following, ckpt)
            if reason:
                plan.steps.append(_Step(rel, following.turn_id, "noop", True, reason))
                return

    def current(r: str) -> object:
        if r not in virt:
            text, tf = _read_disk_text(workspace, r)
            tfs[r] = tf
            plan.disk.setdefault(r, text)
            virt[r] = text
        return virt[r]

    verified = False
    blocked = False
    for rec in reversed(recs):
        if blocked:
            plan.steps.append(_Step(rel, rec.turn_id, "noop"))
            continue
        if strict and not verified:
            reason = _state_mismatch_reason(workspace, rec)
            if reason:
                current(rel)
                plan.steps.append(_Step(rel, rec.turn_id, "noop", True, reason))
                blocked = True
                continue
            # 校验通过：把盘面视为这条记录写完的样子（指纹一致时，文本解码差异不再造成误冲突）
            if not rec.binary and rec.new_content is not None:
                current(rel)
                virt[rel] = rec.new_content
        verified = True
        if rec.binary:
            ckpt = ckpt_for(rec)
            if not ckpt:
                plan.steps.append(_Step(rel, rec.turn_id, "noop", True, "二进制文件缺少写盘前备份，已跳过"))
                continue
            current(rel)  # 记录规划时的磁盘文本，供预览展示
            virt[rel] = _BIN_STATE
            plan.finals[rel] = _FinalOp(kind="ckpt", ckpt=ckpt)
            plan.steps.append(_Step(rel, rec.turn_id, "restore"))
            continue

        cur = current(rel)
        if cur is _BIN_STATE:
            plan.steps.append(_Step(rel, rec.turn_id, "noop", True, "同一文件存在二进制改动，无法安全合并，已跳过"))
            continue
        before, after = rec.old_content, rec.new_content
        if strict and cur != after:
            # plan-20261107-rollback-audit：反推中遇到断链，撤回之前已规划的步骤，整文件保持现状。
            plan.finals.pop(rel, None)
            plan.steps.append(_Step(rel, rec.turn_id, "noop", True, _REASON_CHAIN))
            blocked = True
            continue
        if before is None:
            # 该次写盘新建了文件：回滚 = 删除；盘面已被手动修改则保留
            if cur is not None and cur == after:
                virt[rel] = None
                plan.finals[rel] = _FinalOp(kind="delete")
                plan.steps.append(_Step(rel, rec.turn_id, "delete"))
            elif cur is None:
                plan.steps.append(_Step(rel, rec.turn_id, "noop"))
            else:
                plan.steps.append(_Step(rel, rec.turn_id, "noop", True, "文件已被手动修改，回滚已跳过"))
            continue
        if cur is None:
            # plan-20261018-turn-changes：磁盘上已没有该文件。
            if after is None:
                # 本轮就是删除它（before 有内容、after 为空）：撤销 = 恢复删除前的内容。
                # 旧实现一律按「文件当前不存在」判冲突，导致含删除的轮次整单撤销被拒（只看到 409）；
                # 也不能当 noop——那样会「撤销成功」但文件没被找回。
                virt[rel] = before
                plan.finals[rel] = _FinalOp(kind="write", text=before, tf=tfs.get(rel))
                plan.steps.append(_Step(rel, rec.turn_id, "restore"))
            else:
                # 本轮写了内容、文件却已不存在（被手动删掉等）：无法安全还原，跳过并说明
                plan.steps.append(_Step(rel, rec.turn_id, "noop", True, "文件当前不存在，已跳过"))
            continue
        if before == after:
            plan.steps.append(_Step(rel, rec.turn_id, "noop"))
            continue
        merged, conflict = _merge3(before, after, str(cur))
        if conflict:
            plan.steps.append(_Step(rel, rec.turn_id, "noop", True, "与手动改动存在重叠，已跳过（可手动处理）"))
            continue
        virt[rel] = merged
        plan.finals[rel] = _FinalOp(kind="write", text=merged, tf=tfs.get(rel))
        plan.steps.append(_Step(rel, rec.turn_id, "restore"))


def build_plan(workspace: str, writes: list[RollbackWrite],
               ckpt_for: Callable[[RollbackWrite], str | None], *,
               strict: bool = True) -> RollbackPlan:
    """规划「把写盘序列倒着撤销」的结果，只读不写。

    plan-20261019-toolcard-v2 严格模式（默认）：撤销前先校验磁盘上的文件**是否仍是最新一条记录写完的样子**。
    本轮之后有人手动改过它、删过它、或被其他程序改写，就整文件判为冲突并给出原因——
    撤销与回滚默认整体拒绝，不再把用户的手动改动「三路合并」进撤销结果（此前非重叠的手动改动会被静默合并）。
    """
    writes = _workspace_writes(workspace, writes)
    plan = RollbackPlan(workspace=workspace)
    by_path: dict[str, list[RollbackWrite]] = {}
    for rec in reversed(writes):  # 路径按「最近写入」倒序出现，与此前的步骤顺序一致
        by_path.setdefault(write_path_key(rec.path), [])
    for rec in writes:
        by_path[write_path_key(rec.path)].append(rec)
    for rel, recs in by_path.items():
        if normalize_workspace_path(workspace, rel) is None or not _is_safe_rel_path(rel):
            plan.steps.append(_Step(rel, recs[-1].turn_id, "noop", True, "路径不在当前工作区内，无法撤销"))
        elif all(getattr(r, "op", None) is not None for r in recs):
            _plan_path_grouped(plan, workspace, rel, recs, ckpt_for, strict=strict)
        else:
            _plan_path_legacy(plan, workspace, rel, recs, ckpt_for, strict=strict)

    # plan-20261107-rollback-audit：任何一步断链都整文件跳过，不能留下该文件更晚步骤的部分恢复。
    for step in plan.conflicts:
        plan.finals.pop(step.path, None)
    # 只保留真正改变磁盘的终态：内容与盘面一致的写回、盘面已不存在的删除、备份与盘面字节相同的恢复都不做
    for rel in list(plan.finals):
        op = plan.finals[rel]
        disk_text = plan.disk.get(rel)
        if op.kind == "write" and op.text == disk_text:
            del plan.finals[rel]
        elif op.kind == "delete" and disk_text is None and not path_exists(workspace, rel):
            del plan.finals[rel]
        elif op.kind == "ckpt":
            ck_digest = file_digest(workspace, op.ckpt or "")
            if ck_digest is not None and ck_digest == file_digest(workspace, rel):
                del plan.finals[rel]
    return plan


def plan_preview_rows(plan: RollbackPlan) -> list[dict]:
    """按文件聚合的预览行（与前端 RollbackPreviewFile 对齐）。只展示有改动或有冲突的文件。"""
    by_path: dict[str, list[_Step]] = {}
    for s in plan.steps:
        by_path.setdefault(s.path, []).append(s)
    rows: list[dict] = []
    for rel, steps in by_path.items():
        conflict_steps = [s for s in steps if s.conflict]
        op = plan.finals.get(rel)
        if op is None and not conflict_steps:
            continue
        current = plan.disk.get(rel)
        if op is None:
            action, after = "restore", current
        elif op.kind == "delete":
            action, after = "delete", ""
        elif op.kind == "ckpt":
            # 文本文件按备份字节恢复时带着写前文本，预览能展示恢复后的内容；二进制没有文本可展示
            action, after = "restore", op.text
        else:
            action, after = "restore", op.text
        if conflict_steps and op is not None:
            # 冲突与改动并存（同一文件多步，部分跳过）：预览保持磁盘现状，明确标注
            after = current
        binary_restore = op is not None and op.kind == "ckpt" and op.text is None
        reason = conflict_steps[0].reason if conflict_steps else (
            "二进制文件，回滚按写盘前备份恢复" if binary_restore else None)
        rows.append({
            "path": rel,
            "action": action,
            "conflict": bool(conflict_steps),
            "reason": reason,
            "before": "" if binary_restore else (current or ""),
            "after": after or "",
        })
    return rows


def _apply_plan_sync(plan: RollbackPlan) -> dict:
    """把规划落盘：先备份每个目标文件的原始字节，任一步失败则逐个还原后报错（全部或全不）。"""
    from .rollback_service import _text_codec

    backups: list[tuple[str, bytes | None]] = []
    restored = deleted = 0
    try:
        for rel, op in plan.finals.items():
            p = _fs_path(plan.workspace, rel)
            orig = p.read_bytes() if p.is_file() else None
            backups.append((rel, orig))
            if op.kind == "delete":
                if p.is_file():
                    p.unlink()
                deleted += 1
            elif op.kind == "ckpt":
                if not restore_checkpoint(plan.workspace, op.ckpt or "", rel):
                    raise OSError(f"二进制备份恢复失败: {rel}")
                restored += 1
            else:
                data = _text_codec().encode_text(op.tf, op.text or "") if op.tf is not None else (op.text or "").encode("utf-8")
                p.parent.mkdir(parents=True, exist_ok=True)
                p.write_bytes(data)
                restored += 1
    except Exception as e:  # noqa: BLE001 — 任何中途异常（含编码失败 UnicodeEncodeError）都必须还原，不能留下半回滚的工作区
        logger.warning("[rollback] 应用回滚失败，开始还原已改写的文件: %s", e)
        for rel, orig in reversed(backups):
            try:
                p = _fs_path(plan.workspace, rel)
                if orig is None:
                    if p.is_file():
                        p.unlink()
                else:
                    p.parent.mkdir(parents=True, exist_ok=True)
                    p.write_bytes(orig)
            except OSError:
                logger.exception("[rollback] 还原文件失败（需人工检查）: %s", rel)
        return {"ok": False, "error": f"回滚中断，已还原 {len(backups)} 个文件：{e}"}
    return {"ok": True, "restored": restored, "deleted": deleted}


def _conflict_list(plan: RollbackPlan) -> list[dict]:
    seen: dict[str, str] = {}
    for s in plan.conflicts:
        seen.setdefault(s.path, s.reason or "无法校验文件状态")
    return [{"path": p, "reason": r} for p, r in seen.items()]


async def _rollback_turn_files_precise(workspace: str, writes: list[RollbackWrite],
                                       snap: TurnSnapshot | None = None) -> dict:
    """兼容入口：对给定写盘记录规划并原子应用，返回 restored / deleted / failed / conflicts。

    注意：本函数不做冲突门控（冲突会被跳过、其余照常落盘）。整单回滚请走 rollback_turn，
    它会先检查冲突、停止运行中的任务，再应用同一份规划。
    """
    snaps = {snap.turn_id: snap} if snap is not None else {}
    plan = build_plan(workspace, writes, lambda rec: _checkpoint_for_path(snaps.get(rec.turn_id), rec.path, workspace))
    applied = _apply_plan_sync(plan)
    conflicts = _conflict_list(plan)
    return {
        "ok": bool(applied.get("ok")) and not conflicts,
        "restored": applied.get("restored", 0),
        "deleted": applied.get("deleted", 0),
        "failed": len(conflicts),
        "conflicts": [c["path"] for c in conflicts],
        "conflict_details": conflicts,
    }
