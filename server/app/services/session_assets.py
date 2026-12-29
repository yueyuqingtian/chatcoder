"""会话资产：收集清单、复核归属、清理孤儿文件。只在提交后清理磁盘。"""
import asyncio
import logging
import re
from pathlib import Path
from typing import Any

from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.models.message import Message, Session
from app.persistence.models.turn import Turn

logger = logging.getLogger("app.services.session_service")


# 附件目录名（`uploads/{file_id}/...`）的合法取值：8~32 位十六进制。
# 只认这种形状，避免把消息里形似的字符串当成目录名去删盘。
_FILE_ID_RE = re.compile(r"^[0-9a-f]{8,32}$")
# 每批 id 数：SQLite 单条语句的变量上限是 999，900 留出余量又比原先的 400 少一半往返。
_CHUNK = 900
# 文件系统清理的并发上限：删目录 / 删文件是阻塞调用，放进线程池并发做；
# 限制在 8 个以内，避免句柄与线程开销随批量线性增长。
_IO_CONCURRENCY = 8
# 附件引用探测每批 file_id 数：每个 LIKE 都等于一次全表扫，合并进一条 SQL 后只扫一次。
_UPLOAD_REF_CHUNK = 64
# 备份文件删完后向上收口空目录的层数：checkpoints/session-{sid}/{turn_id}/ 最多两级，
# 再多就会碰到 checkpoints 根（见 _prune_empty_dirs 的 root 保护）。
_CHECKPOINT_PRUNE_LEVELS = 2


def _chunks(ids: list[int]) -> list[list[int]]:
    """按批切分 id 列表：每批远低于 SQLite 的参数个数上限。"""
    return [ids[i:i + _CHUNK] for i in range(0, len(ids), _CHUNK)]


async def purge_session_tool_outputs(session_id: int) -> None:
    """公开入口：清理会话的长工具输出落盘目录。

    plan-560-2311 E1：`archive_service` 与 `worktree_service` 的批量永久删除绕开了
    `delete_session_permanent` 直接调 `purge_session_children`，于是 `uploads/_tool_outputs/{sid}`
    无人清理、按已删会话 id 一直累积。它们跨模块调用，走这个公开入口而不是私有函数。
    """
    await purge_session_tool_outputs_many([session_id])


async def purge_session_tool_outputs_many(session_ids: list[int]) -> int:
    """批量清理这些会话的长工具输出落盘目录，并顺手回收已无主的目录；返回删掉的会话目录数。

    单会话入口原先的每个会话要：一次 fork_info 全表查（判断是否被分支引用）+ 一次会话全表查
    （判定孤儿）+ 一次目录遍历，批量删除 N 个会话就是 2N 次扫描 + N 次 iterdir。这里改为
    **整批只查一次、只列一次目录**，再用 `asyncio.gather` 并发删除（并发度 _IO_CONCURRENCY）。

    保护集合与单会话版一致：仍被分支会话 `output_sources` 引用的源目录不删；
    孤儿目录（既不是现存会话、也没被引用）一并回收，但不计入返回值——
    口径与之前相同（调用方按会话目录数统计）。
    """
    ids = sorted({int(x) for x in session_ids})
    if not ids:
        return 0
    root = _tool_output_root()
    if root is None:
        return 0
    try:
        live, protected = await _tool_output_owners()
    except Exception:  # noqa: BLE001 — 引用集拿不到时宁可少删，不能误删分支还要用的目录
        logger.debug("[session] 查询工具输出目录引用失败，跳过清理", exc_info=True)
        return 0
    try:
        folders = {int(p.name): p for p in root.iterdir() if p.name.isdigit() and p.is_dir()}
    except OSError:
        logger.debug("[session] 列出工具输出目录失败", exc_info=True)
        return 0

    wanted = set(ids)
    # 1) 目标会话自己的目录：只排除仍被分支引用的
    targets = [sid for sid in folders if sid in wanted and sid not in protected]
    # 2) 孤儿目录：既不在现存会话里、也没被分支引用（plan-20261103-fork 的回收口径）
    targets += [sid for sid in folders if sid not in wanted and sid not in live and sid not in protected]
    if not targets:
        return 0

    sem = asyncio.Semaphore(_IO_CONCURRENCY)

    async def _one(sid: int) -> bool:
        async with sem:
            return await asyncio.to_thread(_rmtree_dir, folders[sid])

    results = await asyncio.gather(*(_one(sid) for sid in targets), return_exceptions=True)
    removed = 0
    for sid, res in zip(targets, results):
        if res is True and sid in wanted:
            removed += 1
    return removed


def _tool_output_root():
    """长工具输出的落盘根目录；拿不到配置或目录名时返回 None。"""
    from pathlib import Path

    try:
        from app.core.config import settings
        from app.orchestration.output_paging import SPILL_DIRNAME
    except Exception:  # noqa: BLE001 — 取不到目录名时跳过清理，不影响删除结果
        logger.debug("[session] 取工具输出目录名失败", exc_info=True)
        return None
    return Path(settings.uploads_dir).resolve() / SPILL_DIRNAME


async def _tool_output_owners() -> tuple[set[int], set[int]]:
    """(现存会话 id, 被分支会话 output_sources 引用的源会话 id)——一次查询拿全。"""
    from app.persistence.database import async_session_factory

    async with async_session_factory() as db:
        live = {int(x) for x in (await db.scalars(select(Session.id))).all()}
        infos = (
            await db.scalars(select(Session.fork_info).where(Session.fork_info.is_not(None)))
        ).all()
    protected: set[int] = set()
    for info in infos:
        for sid in (info or {}).get("output_sources", []) or []:
            try:
                protected.add(int(sid))
            except (TypeError, ValueError):
                continue
    return live, protected


def _rmtree_dir(path) -> bool:
    """删除目录（阻塞调用，由调用方放进线程池）；返回是否确实删掉了。"""
    import shutil

    if not path.is_dir():
        return False
    shutil.rmtree(path, ignore_errors=True)
    return not path.exists()


def _attachment_ids(content: Any) -> set[str]:
    """从一条消息内容里取出附件 file_id（只认 8~32 位十六进制的目录名）。"""
    out: set[str] = set()
    if not isinstance(content, dict):
        return out
    for att in content.get("attachments") or []:
        if not isinstance(att, dict):
            continue
        fid = str(att.get("file_id") or "").strip()
        if not fid:
            path = str(att.get("path") or "").replace("\\", "/")
            fid = path.split("/", 1)[0] if "/" in path else ""
        if _FILE_ID_RE.match(fid):
            out.add(fid)
    return out


def collect_room_attachments(db, room_ids) -> set[str]:
    """在删除房间的同一事务内只取附件编号，成功提交后再清理无主文件。"""
    from app.persistence.models.collaboration import Round

    found: set[str] = set()
    for resources in db.scalars(select(Round.resources).where(Round.room_id.in_(room_ids))):
        found |= _attachment_ids(resources)
    return found


async def collect_session_attachments(session_ids: list[int]) -> set[str]:
    """这些会话的用户消息和提问回答引用的附件 file_id。

    plan-562-2318 H4：从 `archive_service` 下沉，供三条删除路径共用。
    **必须在删除写事务之前调用**：消息行删掉之后就再也查不到这些 file_id 了。
    """
    from app.persistence.database import async_session_factory

    found: set[str] = set()
    ids = [int(x) for x in session_ids]
    if not ids:
        return found
    async with async_session_factory() as db:
        for chunk in _chunks(ids):
            rows = await db.execute(
                select(Message.content).where(
                    Message.session_id.in_(chunk),
                    (Message.sender_type == "user") | (
                        (Message.msg_type == "tool_result") &
                        (Message.content["tool"].as_string() == "ask_user_question")
                    ),
                )
            )
            for content in rows.scalars().all():
                found |= _attachment_ids(content)
    return found


async def collect_session_checkpoints(session_ids: list[int]) -> set[str]:
    """这些会话的回滚快照登记的备份文件（工作区 .chatcoder/checkpoints 下，应用生成）。

    plan-562-2318 H4：同样必须在删除写事务之前调用（快照登记行会被删掉）。
    """
    from app.persistence.database import async_session_factory
    from app.persistence.models.rollback import TurnSnapshot

    found: set[str] = set()
    ids = [int(x) for x in session_ids]
    if not ids:
        return found
    async with async_session_factory() as db:
        for chunk in _chunks(ids):
            rows = await db.execute(
                select(TurnSnapshot.file_list).where(TurnSnapshot.session_id.in_(chunk))
            )
            for file_list in rows.scalars().all():
                for item in file_list or []:
                    if isinstance(item, dict) and item.get("ckpt"):
                        found.add(str(item["ckpt"]))
    return found


async def _session_workspaces(db: AsyncSession, session_ids) -> dict[int, str]:
    """会话 → 工作区绝对路径（口径同 rollback_service.resolve_turn_workspace）。

    plan-20261020-archive-plan-doc：登记在 `turns.plan_doc_path` 里的是**相对工作区**路径，
    要按该会话自己的工作区解析——git 工作树优先（`sessions.worktree_path`），没有则回退
    项目路径（`projects.path`）。解析不出工作区的会话不进入结果，其计划文档一律不删。
    """
    from app.persistence.models.project import Project

    ids = sorted({int(x) for x in session_ids})
    if not ids:
        return {}
    raw: dict[int, tuple[str | None, int | None]] = {}
    project_ids: set[int] = set()
    for chunk in _chunks(ids):
        rows = await db.execute(
            select(Session.id, Session.worktree_path, Session.project_id)
            .where(Session.id.in_(chunk))
        )
        for sid, worktree_path, project_id in rows.all():
            pid = int(project_id) if project_id else None
            raw[int(sid)] = (worktree_path, pid)
            if pid is not None:
                project_ids.add(pid)
    project_paths: dict[int, str] = {}
    for chunk in _chunks(sorted(project_ids)):
        rows = await db.execute(select(Project.id, Project.path).where(Project.id.in_(chunk)))
        for pid, path in rows.all():
            project_paths[int(pid)] = str(path or "")
    out: dict[int, str] = {}
    for sid, (worktree_path, pid) in raw.items():
        workspace = worktree_path or (project_paths.get(pid) if pid is not None else None) or ""
        if workspace:
            out[sid] = workspace
    return out


def _plan_doc_target(workspace: str, raw: str) -> Path | None:
    """把登记的方案文档路径解析成绝对路径，并做「ai/ 目录 + chatcoder-plan*.md」白名单校验。

    plan-20261020-archive-plan-doc：整个删除链上**唯一**的路径校验点，口径与
    `engine._stamp_plan_doc` 一致——解析后必须落在该工作区内、直接位于 `ai/` 目录、
    文件名以 `chatcoder-plan` 开头、后缀 `.md`。越界 / 解析失败 / 不符合命名约定
    一律返回 None，调用方跳过，绝不抛异常影响删除结果。
    """
    if not workspace or not raw:
        return None
    try:
        root = Path(workspace).resolve()
        candidate = Path(raw)
        target = (candidate if candidate.is_absolute() else root / raw).resolve()
    except (OSError, ValueError):
        return None
    if root not in target.parents:
        return None
    if target.parent.name != "ai":
        return None
    if not target.name.startswith("chatcoder-plan"):
        return None
    if target.suffix.lower() != ".md":
        return None
    return target


async def collect_session_plan_docs(session_ids: list[int]) -> list[dict]:
    """这些会话产生的计划文档候选（`[{"session_id", "workspace", "path"}]`）。

    plan-20261020-archive-plan-doc：永久删除会话此前只删库行，`{workspace}/ai/chatcoder-plan-*.md`
    永久残留（用户点名要清理的文件之一）。**必须在删除写事务之前调用**：`turns` 行与
    `rollback_writes` 写盘记录随后都会被删掉，提交后再查就再也拿不到这些路径。

    来源两条：
      1. `turns.plan_doc_path`——计划轮登记的实际文档路径；
      2. `rollback_writes.path`——兜底模型自己改名的情形（工程上文档仍由本会话写出，
         但计划轮可能没来得及登记路径）。
    两者都只做「解析 + 白名单」校验，不访问磁盘、不判断文件是否存在——那是删除阶段的事，
    这样收集阶段保持纯读且不受磁盘状态影响。
    """
    from app.persistence.database import async_session_factory
    from app.persistence.models.rollback import RollbackWrite
    from app.services.checkpoint_gc import _path_key

    ids = sorted({int(x) for x in session_ids})
    if not ids:
        return []
    async with async_session_factory() as db:
        workspaces = await _session_workspaces(db, ids)
        rels: dict[int, set[str]] = {}
        for chunk in _chunks(ids):
            rows = await db.execute(
                select(Turn.session_id, Turn.plan_doc_path).where(
                    Turn.session_id.in_(chunk), Turn.plan_doc_path.is_not(None)
                )
            )
            for sid, rel in rows.all():
                if rel:
                    rels.setdefault(int(sid), set()).add(str(rel))
            # 只捞名字里带 chatcoder-plan 的写盘记录：其它写盘路径与计划文档无关，
            # 不筛的话大工作区一次会拉出几万行。
            rows = await db.execute(
                select(RollbackWrite.session_id, RollbackWrite.path).where(
                    RollbackWrite.session_id.in_(chunk),
                    RollbackWrite.path.like("%chatcoder-plan%"),
                )
            )
            for sid, rel in rows.all():
                if rel:
                    rels.setdefault(int(sid), set()).add(str(rel))

    found: dict[str, dict] = {}
    for sid, items in rels.items():
        workspace = workspaces.get(sid) or ""
        for rel in sorted(items):
            target = _plan_doc_target(workspace, rel)
            if target is None:
                continue
            # 同一份文档可能被多个会话登记（模型沿用了历史文件名），只留一条候选
            found.setdefault(_path_key(target), {
                "session_id": sid, "workspace": workspace, "path": str(target),
            })
    return list(found.values())


def _in_checkpoint_dir(path) -> bool:
    """路径是否位于工作区的 .chatcoder/checkpoints 目录内（只动应用自己生成的文件）。"""
    parts = [p.lower() for p in path.parts]
    return any(parts[i] == ".chatcoder" and parts[i + 1] == "checkpoints" for i in range(len(parts) - 1))


def _checkpoint_root(path) -> Path | None:
    """路径所属的 `.chatcoder/checkpoints` 目录（不在该目录下返回 None）。

    plan-20261020-archive-plan-doc：删除空目录要逐级确认「没有越过 checkpoints 根」，
    根目录本身绝不能被 rmdir（工作区里这个目录是要长期存在的）。
    """
    parts = list(path.parts)
    for i in range(len(parts) - 1):
        if parts[i].lower() == ".chatcoder" and parts[i + 1].lower() == "checkpoints":
            return Path(*parts[:i + 2])
    return None


def _prune_empty_dirs(start_dir, root, levels: int = 2) -> int:
    """从 start_dir 起向上删除空目录（最多 levels 级，止于 root）；返回删除的目录数。

    用 `rmdir` 天然实现「非空目录不动」——目录里还有别的快照时它会抛 OSError，直接停手。
    `root` 自己（checkpoints 目录）不删，最多删到它的直接子目录。
    """
    cur = Path(start_dir)
    removed = 0
    for _ in range(max(0, int(levels))):
        try:
            rel = cur.relative_to(root)
        except ValueError:
            break
        if not rel.parts:  # 已到 checkpoints 根，到此为止
            break
        try:
            cur.rmdir()
        except OSError:
            break  # 目录非空或无权删除：保留，不影响已完成的文件清理
        removed += 1
        cur = cur.parent
    return removed


async def remove_orphan_uploads(file_ids: set[str]) -> int:
    """删除不再被任何消息引用的附件目录，返回删除的目录数。

    **必须在删除写事务提交之后调用**：事务内不做磁盘 IO，且「是否还有引用」
    要按删完之后的库判断（分支会话复制过去的消息仍引用时保留该目录）。

    性能：原实现对每个 file_id 各做一次 `LIKE '%fid%'` 全表扫（messages 十万行级时，
    几百个附件就是几百次全表扫，是批量删除慢的主因）。现在先按 _UPLOAD_REF_CHUNK 用
    一条 OR 查询判整批「是否还有任何引用」——删除后绝大多数批次零命中，一次扫描过一批；
    只有命中批次才逐条复核，引用检查的口径与原先完全相同。
    """
    if not file_ids:
        return 0
    from pathlib import Path

    from sqlalchemy import String, cast
    from sqlalchemy import or_ as _or

    from app.core.config import settings
    from app.persistence.database import async_session_factory

    root = Path(settings.uploads_dir).resolve()
    keep: set[str] = set()
    # plan-20261213-collab-queue-attachments：保留协作待发队列引用的上传文件，避免被误删。
    from app.services.collaboration import runtime as collab_runtime

    keep |= collab_runtime.queued_attachment_ids()
    fids = sorted(file_ids)
    async with async_session_factory() as db:
        # plan-20261213-composer-resources：本地普通消息与协作历史可能复用同一上传记录。
        from app.persistence.models.collaboration import Round

        for start in range(0, len(fids), _UPLOAD_REF_CHUNK):
            chunk = fids[start:start + _UPLOAD_REF_CHUNK]
            used = _or(*[cast(Round.resources, String).like(f"%{fid}%") for fid in chunk])
            for resources in await db.scalars(select(Round.resources).where(used)):
                keep |= _attachment_ids(resources)
            probe = _or(*[cast(Message.content, String).like(f"%{fid}%") for fid in chunk])
            if (await db.execute(select(Message.id).where(probe).limit(1))).first() is None:
                continue  # 整批都无引用：省掉逐条查询
            for fid in chunk:
                still_used = (
                    await db.execute(
                        select(Message.id).where(
                            cast(Message.content, String).like(f"%{fid}%")
                        ).limit(1)
                    )
                ).first()
                if still_used is not None:
                    keep.add(fid)

    targets = []
    for fid in fids:
        if fid in keep:
            continue
        target = (root / fid).resolve()
        try:
            target.relative_to(root)  # 防越界：file_id 只允许指向 uploads 下的直接子目录
        except ValueError:
            continue
        targets.append(target)
    if not targets:
        return 0

    sem = asyncio.Semaphore(_IO_CONCURRENCY)

    async def _one(target) -> bool:
        async with sem:
            return await asyncio.to_thread(_rmtree_dir, target)

    results = await asyncio.gather(*(_one(t) for t in targets), return_exceptions=True)
    return sum(1 for r in results if r is True)


async def remove_orphan_checkpoints(paths: set[str]) -> int:
    """删除已无任何快照引用的备份文件；只动 .chatcoder/checkpoints 目录内的文件。

    **必须在删除写事务提交之后调用**（引用集合要按删完之后的库计算）。
    引用集一次查全；`resolve` / `is_file` / `unlink` 是阻塞文件 IO，按 _IO_CONCURRENCY 并发执行。

    plan-20261020-archive-plan-doc：删完文件后把随之为空的父目录一并收口
    （`session-{sid}/{turn_id}/` 与 `session-{sid}/`，最多向上两级，止于 checkpoints 根）。
    旧实现只 unlink 文件，几百个会话删完会在工作区里留下一整片空目录树。
    非空目录 `rmdir` 会失败，直接停手——目录里还有别的快照时绝不触碰。
    返回值口径不变（仍只算删掉的备份文件数），空目录收口属于清理副作用。
    """
    if not paths:
        return 0
    from pathlib import Path

    from app.persistence.database import async_session_factory
    from app.services.checkpoint_gc import _path_key, _referenced_ckpts

    async with async_session_factory() as db:
        refs = await _referenced_ckpts(db)

    def _delete_one(raw: str) -> bool:
        try:
            target = Path(raw).resolve()
        except (OSError, ValueError):
            return False
        if _path_key(target) in refs or not _in_checkpoint_dir(target) or not target.is_file():
            return False
        try:
            target.unlink()
        except OSError:
            logger.debug("[session] 删除备份文件失败 %s", target, exc_info=True)
            return False
        root = _checkpoint_root(target)
        if root is not None:
            try:
                _prune_empty_dirs(target.parent, root, levels=_CHECKPOINT_PRUNE_LEVELS)
            except Exception:  # noqa: BLE001 — 收口空目录失败不影响文件已删的事实
                logger.debug("[session] 收口备份空目录失败 %s", target, exc_info=True)
        return True

    sem = asyncio.Semaphore(_IO_CONCURRENCY)

    async def _one(raw: str) -> bool:
        async with sem:
            return await asyncio.to_thread(_delete_one, raw)

    results = await asyncio.gather(*(_one(raw) for raw in sorted(paths)), return_exceptions=True)
    return sum(1 for r in results if r is True)


async def remove_orphan_plan_docs(candidates: list[dict]) -> int:
    """删除已无任何 turn 引用的计划文档，返回删掉的文件数。

    plan-20261020-archive-plan-doc：**必须在删除写事务提交之后调用**——引用检查要按
    删完之后的库判断：分支会话会继承 `turn_written`，其 `turns.plan_doc_path` 可能仍指向
    同一份文档，这时必须保留（否则分支会话的计划卡与「执行」入口会指向不存在的文件）。

    两道校验缺一不可：
      1. 引用检查：把候选路径换算成工作区相对路径，再按「其它 turn 是否也登记了它」复核。
         相对路径换算是必要的——`turns.plan_doc_path` 存的是相对路径，直接比绝对值永远不等。
      2. 二次白名单：候选在收集阶段已校验过，这里按落盘值重新校验一次（候选可能来自
         调用方传入的外部数据），不满足就跳过，绝不删工作区外的文件。
    单条失败只跳过该条，不抛异常影响删除结果。
    """
    if not candidates:
        return 0
    from app.persistence.database import async_session_factory
    from app.persistence.models.rollback import RollbackWrite
    from app.services.rollback_service import write_path_key

    # 先按工作区规整出「待检候选」：绝对路径 + 该路径的工作区相对写法（用于比对登记值）
    wanted: list[dict] = []
    for item in candidates:
        if not isinstance(item, dict):
            continue
        workspace = str(item.get("workspace") or "")
        raw = str(item.get("path") or "")
        target = _plan_doc_target(workspace, raw)
        if target is None:
            continue
        try:
            rel = write_path_key(str(target.relative_to(Path(workspace).resolve())))
        except (OSError, ValueError):
            continue
        wanted.append({"target": target, "workspace": workspace, "rel": rel})
    if not wanted:
        return 0

    # 引用检查：还有其它 turn 登记同一份文档（相对路径比对，两种斜杠写法都算）就保留。
    # 一次查全部登记值，按批 IN——比逐条 LIKE 全表扫可靠，且不误命中前缀相同的别的文件名。
    still_used: set[str] = set()
    rels = sorted({w["rel"] for w in wanted})
    async with async_session_factory() as db:
        for chunk in _chunks(rels):
            variants: set[str] = set()
            for rel in chunk:
                variants.add(rel)
                variants.add(rel.replace("/", "\\"))
            rows = await db.execute(
                select(Turn.plan_doc_path).where(Turn.plan_doc_path.in_(sorted(variants)))
            )
            for rel in rows.scalars().all():
                if rel:
                    still_used.add(write_path_key(str(rel)))
        # 写盘记录同样可以兜底：模型自改名后路径只写在 rollback_writes 里，
        # 若该记录仍存在（分支会话继承了 turn_written）则说明还有会话引用它。
        if still_used != set(rels):
            for chunk in _chunks(rels):
                variants = set()
                for rel in chunk:
                    variants.add(rel)
                    variants.add(rel.replace("/", "\\"))
                rows = await db.execute(
                    select(RollbackWrite.path).where(RollbackWrite.path.in_(sorted(variants)))
                )
                for rel in rows.scalars().all():
                    if rel:
                        still_used.add(write_path_key(str(rel)))

    def _delete_one(item: dict) -> bool:
        target: Path = item["target"]
        if write_path_key(item["rel"]) in still_used:
            return False
        if not target.is_file():
            return False
        try:
            target.unlink()
            return True
        except OSError:
            logger.debug("[session] 删除计划文档失败 %s", target, exc_info=True)
            return False

    sem = asyncio.Semaphore(_IO_CONCURRENCY)

    async def _one(item: dict) -> bool:
        async with sem:
            return await asyncio.to_thread(_delete_one, item)

    results = await asyncio.gather(*(_one(item) for item in wanted), return_exceptions=True)
    return sum(1 for r in results if r is True)


async def _remove_session_assets(attachments: set[str], checkpoints: set[str],
                                 plan_docs: list[dict] | None = None) -> int:
    """删除写事务提交后清理附件目录、孤儿备份文件与计划文档，返回删除的文件/目录数。

    三段各自 try：任何一段抛错都不该连带跳过其余清理。失败只记日志——
    库里的行已经删掉，磁盘残留属于可事后清理的问题，不能反过来报删除失败。
    """
    removed = 0
    try:
        removed += await remove_orphan_uploads(attachments)
    except Exception:  # noqa: BLE001
        logger.warning("[session] 清理附件目录失败（不影响删除结果）", exc_info=True)
    try:
        removed += await remove_orphan_checkpoints(checkpoints)
    except Exception:  # noqa: BLE001
        logger.warning("[session] 清理回滚备份文件失败（不影响删除结果）", exc_info=True)
    if plan_docs:
        try:
            removed += await remove_orphan_plan_docs(plan_docs)
        except Exception:  # noqa: BLE001
            logger.warning("[session] 清理计划文档失败（不影响删除结果）", exc_info=True)
    return removed
