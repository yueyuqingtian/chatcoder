"""计划文件作用域、归属和过期提案处理。"""
import logging
from datetime import datetime, timezone
from pathlib import Path
from sqlalchemy.ext.asyncio import AsyncSession

logger = logging.getLogger("app.orchestration.engine")


def _resolve_workspace(session, project) -> str:
    if session.worktree_path:
        return session.worktree_path
    return project.path if project else ""


def _plan_doc_belongs_to_other(name: str, session_id: int) -> bool:
    """文件名是否**确属另一个会话**的方案文档（串会话防护）。

    约定名：`chatcoder-plan-<sid>.md` / `chatcoder-plan-<sid>-<tid>.md`。
    另有历史与 AI 自命名的变体，如
    `chatcoder-plan-7-20260801_100000.md`（本会话，带时间戳）、
    `chatcoder-plan-20260801_100000.md`（纯时间戳，无法归属）。

    判定（保守——只有能**确定**归属别的会话时才返回 True）：
      1. 剥掉 `chatcoder-plan` 前缀与 `.md` 后缀；
      2. **只看紧跟前缀的第一段**（命名约定里会话 id 就在这个位置），
         后续的 turn id / 时间戳段一律不参与归属判断
         ——否则 `20260801_100000` 这类时间戳会被误当成会话 id；
      3. 该段必须是**纯数字且长度 ≤ 6**（日期 8 位、时间 6 位会被下列规则挡掉：
         日期段长度 8 直接排除；时间段不会出现在首位，因为首位即会话 id）；
         若首位就是 8 位以上数字（纯时间戳命名）→ 视为**无法归属** → 返回 False；
      4. 可解析且不等于本会话 id → 属于别的会话（True）。

    例（session_id=7）：
      chatcoder-plan-7-20260801_100000.md → 首段 7 == 7        → 本会话
      chatcoder-plan-9-20260801_100000.md → 首段 9 != 7        → 别的会话（丢弃）
      chatcoder-plan-20260801_100000.md   → 首段 8 位，不认   → 保留（无法归属）
    """
    stem = name[len("chatcoder-plan"):]
    if stem.lower().endswith(".md"):
        stem = stem[:-3]
    # 首段：前缀后可能紧跟 `-`/`_`/`.`，取第一个非空片段
    first = next((s for s in stem.replace("_", "-").replace(".", "-").split("-") if s), "")
    # 纯时间戳命名（8 位日期打头）不参与归属判断
    if not first.isdigit() or len(first) > 6:
        return False
    try:
        n = int(first)
    except ValueError:
        return False
    return 1 <= n <= 999_999 and n != session_id


def _find_plan_document(workspace: str, session_id: int | None = None,
                        turn_id: int | None = None, since_ts: float | None = None,
                        turn_written: list[Path] | None = None) -> Path | None:
    """定位 /plan 阶段约定的方案文件；只读不执行。返回实际文件路径。

    plan-95: 文档按 turn 唯一命名 ai/chatcoder-plan-<sid>-<tid>.md；传入 since_ts
    （本 turn 开始时间）后仅接受该时刻之后有更新的候选——同会话再次规划时，
    即使 AI 自行改名写新文档，也不会解析到上一任务的旧文档。
    since_ts 为 None 时保持旧行为（取最新已知方案，供执行阶段回读）。
    plan-85-379: turn_written 传入「本 turn 实际写盘记录」中的 ai/chatcoder-plan*.md
    候选——归属事实优先于文件名编号推断，模型命名偏差（如沿用历史文档编号）时
    仍能命中本会话刚写出的文档（此前会被串会话防护误判为别的会话而丢弃）。
    """
    if not workspace:
        return None
    root = Path(workspace).resolve()

    def _safe(path: Path) -> Path | None:
        try:
            resolved = path.resolve()
            if resolved.is_file() and (resolved == root or root in resolved.parents):
                return resolved
        except OSError:
            pass
        return None

    def _fresh(path: Path) -> bool:
        if since_ts is None:
            return True
        try:
            return path.stat().st_mtime >= since_ts
        except OSError:
            return False

    # 1. 本 turn 专属约定名（多次规划互不覆盖）
    if turn_id is not None:
        found = _safe(root / "ai" / f"chatcoder-plan-{session_id}-{turn_id}.md")
        if found is not None and _fresh(found):
            return found

    # 1.5 本 turn 实际写盘记录（plan-85-379）：归属的权威依据，先于文件名编号推断。
    #   串会话防护按「文件名首段数字」判定归属，模型命名偏差（沿用历史编号，如把
    #   session-83 的文档写成 chatcoder-plan-75-334.md）时会把本会话刚写出的文档
    #   误判为别的会话而丢弃，表现为"文档明明写了却报未生成"。
    if turn_written:
        fresh_written = [p for p in turn_written if _safe(p) is not None and _fresh(p)]
        if fresh_written:
            return max(fresh_written, key=lambda p: p.stat().st_mtime)

    # 2. 本会话绑定名：仅当本轮确有更新时才可直接命中（防复用上一任务旧文档）
    if session_id is not None:
        found = _safe(root / "ai" / f"chatcoder-plan-{session_id}.md")
        if found is not None and _fresh(found):
            return found

    # 3. 扫描变体（chatcoder-plan*.md），过滤陈旧文档后按 mtime 取最新。
    #
    # 【串会话修复】这里此前是 `p.name.startswith("chatcoder-plan")` —— **不区分归属**，
    #   于是同一个工作区里别的会话刚写出的方案文档会被本会话命中（mtime 更新者胜），
    #   表现为"当前会话拿到了另一个会话的计划"：需求全集、后续执行体全部串台。
    #
    #   判定规则（保留既有兼容性，只丢弃"确属别的会话"的文档）：
    #     - 文件名里带 `<sid>` 段（chatcoder-plan-<sid>[-…].md）→ 必须等于本会话 id；
    #     - 文件名里带**别的数字段**且该段能解析成本会话之外的 id → 丢弃；
    #     - 完全无法归属（如 chatcoder-plan-20260801_100000.md，纯时间戳）→ 保留，
    #       交给 since_ts 新鲜度与调用方判定（既有测试 test_plan_document_timestamped_
    #       without_session_id 覆盖此兼容路径）。
    ai_dir = root / "ai"
    try:
        candidates = []
        for p in ai_dir.iterdir():
            if not (p.is_file() and p.suffix.lower() == ".md"):
                continue
            if not p.name.startswith("chatcoder-plan"):
                continue
            if not _fresh(p):
                continue
            if session_id is not None and _plan_doc_belongs_to_other(p.name, int(session_id)):
                continue
            candidates.append(p)
        if candidates:
            return max(candidates, key=lambda p: p.stat().st_mtime)
    except OSError:
        pass

    # 4. 兼容旧通用名（同样受新鲜度约束）。
    #    【串会话修复】通用名无法归属到具体会话，仅在 session_id 未知时作为最后手段，
    #    且带 since_ts 新鲜度约束——避免拿历史遗留文档当本轮方案。
    for name in ("chatcoder-plan.md", "plan.md"):
        found = _safe(root / "ai" / name)
        if found is not None and _fresh(found):
            return found
    return None


def _read_plan_document(workspace: str, session_id: int | None = None) -> str:
    """读取 /plan 阶段约定的方案文件；只读，不执行文件内容。

    返回 _find_plan_document 命中的最新文档全文（上限 24000 字符）。
    """
    path = _find_plan_document(workspace, session_id)
    if path is None:
        return ""
    try:
        return path.read_text(encoding="utf-8", errors="replace")[:24000]
    except OSError:
        return ""


def _stamp_plan_doc(workspace: str, rel_path: str | None, status: str,
                    extra: str = "") -> None:
    """plan-644: 往方案文档头部插入状态元数据行（模型与人可读的冗余标注）。

    状态真值以 turns.plan_status 为准；本函数任何失败仅记日志不抛出。
    仅接受工作区内 ai/ 目录下 chatcoder-plan*.md，防数据库异常值指向任意文件。
    同一状态重复标注幂等（头部已有同状态行则跳过）。
    """
    if not workspace or not rel_path:
        return
    root = Path(workspace).resolve()
    try:
        target = (root / rel_path).resolve()
        if not (target.is_file() and root in target.parents
                and target.parent.name == "ai"
                and target.name.startswith("chatcoder-plan")
                and target.suffix.lower() == ".md"):
            return
        text = target.read_text(encoding="utf-8", errors="replace")
        if text.startswith(f"<!-- plan-status: {status} "):
            return
        ts = datetime.now(timezone.utc).isoformat(timespec="seconds")
        line = f"<!-- plan-status: {status} @ {ts}{extra} -->"
        target.write_text(line + "\n" + text, encoding="utf-8")
    except OSError:
        logger.debug("[engine] 方案文档状态标注失败(非阻塞) path=%s", rel_path, exc_info=True)


def _read_plan_document_exact(workspace: str, rel_path: str | None) -> str:
    """plan-644: 按 turn 持久化的精确路径读取方案文档（上限 16000 字符）。

    用于确认执行阶段：用户确认哪份文档就执行哪份，不再受 mtime 扫描竞态
    （"确认旧方案却执行了更新的新文档"）影响。路径限制在工作区内且命中
    chatcoder-plan*.md 约定；不满足或读取失败返回空串（调用方回退旧逻辑）。
    """
    if not workspace or not rel_path:
        return ""
    root = Path(workspace).resolve()
    try:
        target = (root / rel_path).resolve()
        if not (target.is_file() and root in target.parents
                and target.name.startswith("chatcoder-plan")
                and target.suffix.lower() == ".md"):
            return ""
        return target.read_text(encoding="utf-8", errors="replace")[:16000]
    except OSError:
        return ""


async def _supersede_stale_proposed(db: AsyncSession, session_id: int,
                                    new_turn_id: int, workspace: str) -> None:
    """plan-644: 新一轮方案文档解析成功 -> 同会话其余 proposed 计划标记为已被取代。

    旧待确认方案在用户发起下一轮规划时失效（配合 start_turn 开头 v26 的
    turn 级作废逻辑：turn.status 已置 cancelled，此处补 plan_status 语义）。
    数据库为状态真值源；文档头元数据行写失败不阻塞。
    """
    from .engine import _patch_turn_bulk

    from sqlalchemy import select as _select

    from app.persistence.models.turn import Turn as _Turn
    from sqlalchemy.orm import load_only
    res = await db.execute(_select(_Turn).options(
        load_only(_Turn.id, _Turn.plan_doc_path, raiseload=True)
    ).where(
        _Turn.session_id == session_id,
        _Turn.id != new_turn_id,
        _Turn.plan_status == "proposed",
    ))
    stale = list(res.scalars().all())
    if stale:
        for t in stale:
            _stamp_plan_doc(workspace, t.plan_doc_path, "superseded", f" by turn {new_turn_id}")
        await _patch_turn_bulk([t.id for t in stale], plan_status="superseded")
        logger.info("[engine] turn=%s 取代旧待确认方案 turns=%s",
                    new_turn_id, [t.id for t in stale])


async def _turn_written_plan_docs(db: AsyncSession, session_id: int, turn_id: int,
                                  workspace: str) -> list[Path]:
    """本 turn（session + turn 双键）实际写入的方案文档候选（plan-85-379）。

    rollback_writes 记录 fs_write 等写盘操作的目标路径，是「谁在哪个 turn 写出」
    的权威依据——不受模型文件名编号偏差影响。串会话防护按文件名首段数字推断归属，
    模型沿用历史编号命名时会把本会话文档误判为别的会话而丢弃（表现为"文档明明写了
    却报未生成"）；此处返回的候选交给 _find_plan_document 优先采用。
    查询失败/无记录返回空列表——调用方回退既有文件名推断逻辑，旧行为不变。
    """
    from .engine import rollback_service

    if not workspace:
        return []
    try:
        writes = await rollback_service.list_turn_writes(db, session_id, turn_id)
    except Exception:
        logger.debug("[engine] 计划文档写盘记录查询失败(非阻塞)", exc_info=True)
        return []
    root = Path(workspace).resolve()
    out: list[Path] = []
    for w in writes:
        # list_turn_writes 语义为 turn_id >= 查询值（回滚用）：此处只认本 turn 的记录
        _w_turn = getattr(w, "turn_id", None)
        if _w_turn is not None and int(_w_turn) != int(turn_id):
            continue
        rel = str(getattr(w, "path", "") or "").replace("\\", "/").lstrip("/")
        name = rel.rsplit("/", 1)[-1]
        if not name.startswith("chatcoder-plan") or not name.lower().endswith(".md"):
            continue
        try:
            target = (root / rel).resolve()
            if (target.is_file() and target not in out
                    and (target == root or root in target.parents)):
                out.append(target)
        except OSError:
            continue
    return out


def _resolve_plan_doc(workspace: str, session_id: int, out_kind: str,
                      turn_id: int | None = None,
                      since_ts: float | None = None,
                      turn_written: list[Path] | None = None) -> tuple[Path | None, str]:
    """v2.2 (plan-88): 解析 /plan 方案文档——命中且内容非空才视为有效。

    plan-95: 按 turn 解析（turn_id + since_ts），只认本轮写出的文档。
    plan-85-379: turn_written 为本 turn 实际写盘记录中的文档候选（见
    _turn_written_plan_docs），优先于文件名编号推断，模型命名偏差时仍能命中。
    返回 (path, source)；文档缺失或内容为空返回 (None, "")，
    由调用方判定 turn 失败（不生成提案，避免"无文档也弹计划卡"）。
    """
    path = _find_plan_document(workspace, session_id, turn_id=turn_id, since_ts=since_ts,
                               turn_written=turn_written)
    if path is None:
        return None, ""
    try:
        source = path.read_text(encoding="utf-8", errors="replace")[:24000]
    except OSError:
        return None, ""
    if not source.strip():
        return None, ""
    return path, source


async def _expire_prior_proposals(db: AsyncSession, session_id: int, turn_id: int, session, project) -> None:
    """用户开始新轮次时，关闭较早的提案和关联步骤；不改动其他会话和当前轮次。"""
    from .engine import (
        _patch_task_bulk, _patch_turn_bulk, _patch_turn_cancel, broadcast_turn_updated,
    )

    from sqlalchemy.orm import load_only

    # v26: 新 turn 开始时，同一会话中更早的待确认提案（awaiting_confirmation 的
    # proposed group）视为过期作废——用户反复调整方案时旧提案不再可确认，
    # 前端旧方案卡片对应的确认请求会得到 409，避免"旧卡片一直可点"的混乱。
    # plan-95: 作废结果立即 commit 并广播——此前仅 flush、commit 在任务创建之后，
    # 前端收到 turn.started 即刻拉取 tasks 仍读到未提交的旧 proposed group，
    # 刚被清掉的计划卡瞬间复活（"不该展示时展示"的竞态根因）。
    try:
        from sqlalchemy import select as _select

        from app.persistence.models.task import Task as _Task
        from app.persistence.models.turn import Turn as _Turn
        stale_res = await db.execute(_select(_Task).options(
            load_only(_Task.id, _Task.turn_id, raiseload=True)
        ).where(
            _Task.session_id == session_id,
            _Task.kind == "group",
            _Task.status == "proposed",
            _Task.turn_id.is_not(None),
            _Task.turn_id < turn_id,
        ))
        stale_groups = list(stale_res.scalars().all())
        stale_turn_ids: set[int] = {g.turn_id for g in stale_groups if g.turn_id is not None}
        if stale_groups:
            group_ids = [g.id for g in stale_groups]
            step_res = await db.execute(_select(_Task).options(
                load_only(_Task.id, _Task.status, raiseload=True)
            ).where(
                _Task.parent_task_id.in_(group_ids),
            ))
            step_ids = [st.id for st in step_res.scalars().all() if st.status == "proposed"]
            if step_ids:
                await _patch_task_bulk(step_ids, status="cancelled", is_hidden=True)
            await _patch_task_bulk(group_ids, status="cancelled", is_hidden=True)
            logger.info("[engine] turn=%s 作废旧提案 groups=%s", turn_id, group_ids)
        # plan-95: 同步关闭旧 turn 的待确认态——前端 refreshTasks 以 turn 状态为
        # 展示守卫，旧 turn 不再是 awaiting_confirmation 后旧卡无法复活
        stale_turn_res = await db.execute(_select(_Turn).options(
            load_only(_Turn.id, raiseload=True)
        ).where(
            _Turn.session_id == session_id,
            _Turn.status == "awaiting_confirmation",
            _Turn.id < turn_id,
        ))
        stale_turns = list(stale_turn_res.scalars().all())
        if stale_turns:
            await _patch_turn_cancel(stale_turns, [t.id for t in stale_turns])
            stale_turn_ids.update(t.id for t in stale_turns)

        # 计划卡作废状态持久化：发新消息 = 放弃旧计划，上面只改了 turn.status，
        # plan_status 仍停在 proposed；前端（含重启后）以 plan_status 为真值源
        # 恢复计划卡，旧卡的「取消 / 确认执行」按钮会重新长出（本次修复的 bug）。
        # 与 _supersede_stale_proposed 同语义：此处补标 superseded 并广播，
        # 不依赖"下一轮方案解析成功"这一时机（普通消息轮同样生效）。
        stale_plan_res = await db.execute(_select(_Turn).options(
            load_only(_Turn.id, _Turn.plan_doc_path, raiseload=True)
        ).where(
            _Turn.session_id == session_id,
            _Turn.id < turn_id,
            _Turn.plan_status == "proposed",
        ))
        stale_plan_turns = list(stale_plan_res.scalars().all())
        if stale_plan_turns:
            _plan_ws = _resolve_workspace(session, project)
            for _st in stale_plan_turns:
                _stamp_plan_doc(_plan_ws, _st.plan_doc_path, "superseded", f" by turn {turn_id}")
            await _patch_turn_bulk([t.id for t in stale_plan_turns], plan_status="superseded")
            stale_turn_ids.update(t.id for t in stale_plan_turns)
            logger.info("[engine] turn=%s 发新消息作废旧待确认方案 turns=%s",
                        turn_id, [t.id for t in stale_plan_turns])

        if stale_groups or stale_turns or stale_plan_turns:
            for stale_tid in sorted(stale_turn_ids):
                try:
                    await broadcast_turn_updated(session_id, stale_tid, "cancelled")
                except Exception:
                    logger.debug("[engine] 旧提案 turn 广播失败(非阻塞)", exc_info=True)
    except Exception:
        logger.debug("[engine] 旧提案作废失败(非阻塞)", exc_info=True)
