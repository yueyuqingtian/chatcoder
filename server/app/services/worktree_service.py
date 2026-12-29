"""工作树服务的兼容入口：提交、应用、合并建议与进度广播。"""
import asyncio
import logging

from sqlalchemy.ext.asyncio import AsyncSession

# 旧调用方和扩展仍可从本模块导入；子模块之间按职责单向依赖。
from .worktree_git import (
    _SKIP_DIRS as _SKIP_DIRS,
    _TIMEOUT as _TIMEOUT,
    _TOOL_DIR as _TOOL_DIR,
    _WT_DIR as _WT_DIR,
    _branch_exists as _branch_exists,
    _branch_of_worktree as _branch_of_worktree,
    _default_branch as _default_branch,
    _delete_local_branch as _delete_local_branch,
    _ensure_excluded as _ensure_excluded,
    _ensure_tool_dir_ignored as _ensure_tool_dir_ignored,
    _force_rmtree as _force_rmtree,
    _git as _git,
    _has_commits as _has_commits,
    _is_repo_dirty as _is_repo_dirty,
    _norm as _norm,
    _pick_member as _pick_member,
    _project_of as _project_of,
    _repo_root_of as _repo_root_of,
    _repos_of_project as _repos_of_project,
    _require_initial_commit as _require_initial_commit,
    _require_repo as _require_repo,
    _source_repo_of as _source_repo_of,
    _status_lines as _status_lines,
    _wt_dir_of as _wt_dir_of,
    worktree_members as worktree_members,
)
from .worktree_listing import (
    _describe_candidates as _describe_candidates,
    _worktree_summary as _worktree_summary,
    list_repo_candidates as list_repo_candidates,
    list_worktrees as list_worktrees,
    worktree_repos as worktree_repos,
)
from .worktree_registry import (
    _Path_name as _Path_name,
    _build_group as _build_group,
    _create_worktree_group as _create_worktree_group,
    _purge_tool_outputs_of as _purge_tool_outputs_of,
    _require_repo_path as _require_repo_path,
    cleanup_stale_worktrees as cleanup_stale_worktrees,
    create_worktree as create_worktree,
    create_worktree_for_project as create_worktree_for_project,
    remove_worktree as remove_worktree,
    remove_worktree_project as remove_worktree_project,
)
from .worktree_preview import (
    _CONFLICT_MARKER_RE as _CONFLICT_MARKER_RE,
    _DIRECTIONS as _DIRECTIONS,
    _DIR_FROM_MAIN as _DIR_FROM_MAIN,
    _DIR_TO_MAIN as _DIR_TO_MAIN,
    _change_side as _change_side,
    _has_conflict_markers as _has_conflict_markers,
    _ls_tree_files as _ls_tree_files,
    _merge_file_text as _merge_file_text,
    _merge_preview as _merge_preview,
    _merge_preview_fallback as _merge_preview_fallback,
    _merge_sides as _merge_sides,
    _read_work_file as _read_work_file,
    _resolve_single as _resolve_single,
    _show_bytes_text as _show_bytes_text,
    _show_text as _show_text,
    _status_of_letter as _status_of_letter,
    _working_files as _working_files,
    is_binary_text as is_binary_text,
    merge_file_blobs as merge_file_blobs,
    merge_preview as merge_preview,
)

logger = logging.getLogger(__name__)


async def merge_apply(db: AsyncSession, worktree_project_id: int, files: list[dict],
                      *, direction: str = _DIR_TO_MAIN, repo: str = "",
                      preview_id: str | None = None, release_db: bool = False) -> dict:
    """HTTP 仅接受有效预览；内部兼容调用也必须和全新自动合并结果逐项相同。"""
    from app.services import merge_publish, merge_receipts as mr
    automatic_only = preview_id is None
    if automatic_only:
        preview = await merge_preview(db, worktree_project_id, direction=direction, repo=repo, for_apply=True)
        preview_id = preview.get("preview_id")
        if not preview_id:
            raise mr.Conflict(preview.get("apply_disabled") or "请重新预览可应用文件")
    ctx = await _merge_sides(db, worktree_project_id, direction, repo)
    receipt = mr.take(mr.context(ctx, repo), preview_id)
    label = f"工作树 {ctx['wt'].name}"
    src, dst = (label, "主工作区") if direction == _DIR_TO_MAIN else ("主工作区", label)
    message = f"merge(worktree): {src} → {dst}（{len(files)} 个文件）"
    if release_db:
        await db.close()
    return await asyncio.to_thread(merge_publish.apply, receipt, files, message, automatic_only=automatic_only)


async def commit_worktree(db: AsyncSession, worktree_project_id: int, *,
                          side: str = "worktree", message: str | None = None, repo: str = "") -> dict:
    """提交某一侧的未提交改动（side=worktree 提交工作树，side=main 提交主工作区）。

    合并前若来源侧有未提交改动，前端会先弹提示；用户确认后调用本接口自动提交，
    使这些改动成为正式提交后再走合并流程。
    """
    ctx = await _merge_sides(db, worktree_project_id, _DIR_TO_MAIN, repo)
    # 工作树一侧是该成员的工作树目录，主工作区一侧是它的源仓库（plan-20261019-git-multirepo）
    target_dir = ctx["member"]["path"] if side == "worktree" else ctx["repo"]
    if not await _is_repo_dirty(target_dir):
        return {"ok": True, "committed": False, "message": "没有需要提交的改动"}

    what = f"工作树 {ctx['wt'].name}" if side == "worktree" else "主工作区"
    msg = message or f"chore(worktree): 提交{what}的改动（合并前自动提交）"
    await _git(target_dir, "add", "-A")
    ok, out, err = await _git(target_dir, "-c", "user.name=chatcoder", "-c", "user.email=chatcoder@local",
                              "commit", "-m", msg)
    if not ok and "nothing to commit" not in (out + err):
        raise ValueError(f"提交失败: {(err or out)[:200]}")
    logger.info("工作树 %s：已提交 %s 的改动", ctx["wt"].id, what)
    return {"ok": True, "committed": True, "message": f"已提交{what}的改动"}


# ── plan-308-1542 需求3-A：AI 自动合并的进度事件流 ──

async def _emit_merge_progress(session_id: int | None, payload: dict) -> None:
    """把合并进度广播给前端（失败静默，绝不影响合并主流程）。

    走会话级通道（debug.paused 同款）：payload 带 session_id，前端按会话归属校验。
    """
    if not session_id:
        return
    try:
        from app.orchestration.agent_events import broadcast as _b
        await _b(int(session_id), {"event": "merge.progress", "payload": payload})
    except Exception:  # noqa: BLE001
        logger.debug("[worktree] 合并进度广播失败(非阻塞)", exc_info=True)


def _tool_label(model_name: str | None = None) -> str:
    return f"model:{model_name}" if model_name else "model:默认"


async def ai_merge_all(db: AsyncSession, worktree_project_id: int, *,
                       direction: str = _DIR_TO_MAIN, model_id: int | None = None,
                       session_id: int | None = None, merge_id: str | None = None,
                       repo: str = "", for_apply: bool = False) -> dict:
    """一键 AI 智能合并：git 判定 → 冲突文件逐个求模型建议，全程广播进度。

    plan-308-1542 需求3-A：用户要求"AI 自动合并要有进度展示（像消息流那样展示 AI 进度、
    工具调用、消息），并且 AI 会汇报结果"。因此本函数：
      1) 先跑 git 判定（预览），把"哪些由 git 自动合入、哪些真冲突"实时报出；
      2) 非冲突文件**不调模型**（git 已合好），只报结果——省 token 也更快；
      3) 冲突文件逐个调模型，每个文件的开始/工具/结果都广播；
      4) 最后广播 done，携带汇总报告（MergeReport）。
    """
    import time as _time
    import uuid as _uuid

    mid = merge_id or f"m-{_uuid.uuid4().hex[:12]}"
    t0 = _time.time()
    await _emit_merge_progress(session_id, {
        "merge_id": mid, "session_id": session_id, "direction": direction,
        "phase": "prepare", "detail": "开始合并：准备 git 判定…",
    })

    try:
        preview = await merge_preview(db, worktree_project_id, direction=direction, repo=repo, for_apply=for_apply)
    except ValueError as e:
        await _emit_merge_progress(session_id, {
            "merge_id": mid, "session_id": session_id, "direction": direction,
            "phase": "error", "ok": False, "detail": str(e),
        })
        return {"ok": False, "merge_id": mid, "error": str(e)}

    if for_apply and preview.get("apply_disabled"):
        await _emit_merge_progress(session_id, {"merge_id": mid, "session_id": session_id,
                                   "phase": "error", "ok": False, "detail": preview["apply_disabled"]})
        return {"ok": False, "merge_id": mid, "preview": preview, "error": preview["apply_disabled"]}
    files = preview.get("files") or []
    engine = preview.get("engine") or "git"
    pending = [f for f in files if f.get("status") != "deleted"]
    conflicts = [f for f in pending if f.get("conflict")]

    await _emit_merge_progress(session_id, {
        "merge_id": mid, "session_id": session_id, "direction": direction,
        "phase": "detect", "total": len(pending), "index": 0,
        "detail": f"git 合并分析完成（引擎 {engine}）：共 {len(pending)} 个文件，"
                  f"其中 {len(conflicts)} 个真冲突需要处理",
    })

    report: dict = {
        "total": len(pending), "git": 0, "ai": 0, "conflicted": 0, "failed": 0,
        "skipped": 0, "elapsed_ms": 0, "engine": engine, "files": [],
    }
    resolved: dict[str, str] = {}

    for i, f in enumerate(pending, start=1):
        rel = f["path"]
        tf = _time.time()
        await _emit_merge_progress(session_id, {
            "merge_id": mid, "session_id": session_id, "direction": direction,
            "phase": "file_start", "path": rel, "index": i, "total": len(pending),
            "detail": ("冲突文件，交由 AI 合并" if f.get("conflict") else "git 已自动合入"),
        })

        if not f.get("conflict"):
            # git 干净合入（含单侧改动）——不调模型
            merged = f.get("merged")
            if merged is not None:
                resolved[rel] = merged
            report["git"] += 1
            report["files"].append({"path": rel, "result": "git",
                                    "ms": int((_time.time() - tf) * 1000)})
            await _emit_merge_progress(session_id, {
                "merge_id": mid, "session_id": session_id, "direction": direction,
                "phase": "file_done", "path": rel, "index": i, "total": len(pending),
                "ok": True, "elapsed_ms": int((_time.time() - tf) * 1000),
                "detail": "git 自动合入完成",
            })
            continue

        if f.get("binary") or f.get("needs_manual"):
            # 二进制/必须人工选一侧：不调模型
            report["conflicted"] += 1
            report["files"].append({"path": rel, "result": "manual",
                                    "reason": f.get("reason") or "需人工选择一侧",
                                    "ms": int((_time.time() - tf) * 1000)})
            await _emit_merge_progress(session_id, {
                "merge_id": mid, "session_id": session_id, "direction": direction,
                "phase": "file_done", "path": rel, "index": i, "total": len(pending),
                "ok": False, "elapsed_ms": int((_time.time() - tf) * 1000),
                "detail": f.get("reason") or "需人工处理",
            })
            continue

        await _emit_merge_progress(session_id, {
            "merge_id": mid, "session_id": session_id, "direction": direction,
            "phase": "tool", "path": rel, "index": i, "total": len(pending),
            "tool": "git merge-file --diff3", "detail": "已由 git 生成冲突标记，正在请求 AI 合并建议",
        })
        res = await ai_merge_suggest(db, worktree_project_id, rel, None,
                                     direction=direction, model_id=model_id, repo=repo)
        if res.get("ok") and res.get("suggestion"):
            resolved[rel] = res["suggestion"]
            report["ai"] += 1
            report["files"].append({"path": rel, "result": "ai",
                                    "ms": int((_time.time() - tf) * 1000)})
            await _emit_merge_progress(session_id, {
                "merge_id": mid, "session_id": session_id, "direction": direction,
                "phase": "file_done", "path": rel, "index": i, "total": len(pending),
                "ok": True, "tool": _tool_label(res.get("model")),
                "elapsed_ms": int((_time.time() - tf) * 1000),
                "detail": f"AI 已给出合并结果（{_tool_label(res.get('model'))}）",
            })
        else:
            report["failed"] += 1
            reason = res.get("error") or "AI 未给出建议"
            report["files"].append({"path": rel, "result": "failed", "reason": reason,
                                    "ms": int((_time.time() - tf) * 1000)})
            await _emit_merge_progress(session_id, {
                "merge_id": mid, "session_id": session_id, "direction": direction,
                "phase": "file_done", "path": rel, "index": i, "total": len(pending),
                "ok": False, "elapsed_ms": int((_time.time() - tf) * 1000),
                "detail": reason,
            })

    report["elapsed_ms"] = int((_time.time() - t0) * 1000)
    await _emit_merge_progress(session_id, {
        "merge_id": mid, "session_id": session_id, "direction": direction,
        "phase": "done", "ok": report["failed"] == 0,
        "total": len(pending), "elapsed_ms": report["elapsed_ms"],
        "detail": (f"合并完成：git 自动合入 {report['git']} 个，AI 解决 {report['ai']} 个，"
                   f"待人工 {report['conflicted']} 个，失败 {report['failed']} 个，"
                   f"耗时 {report['elapsed_ms'] / 1000:.1f}s"),
        "summary": report,
    })
    logger.info("[worktree] AI 合并完成 worktree=%s merge_id=%s: %s",
                worktree_project_id, mid, {k: v for k, v in report.items() if k != "files"})
    hint = {k: preview[k] for k in ("preview_id", "apply_disabled") if k in preview}
    return {"ok": True, "merge_id": mid, "resolved": resolved, "report": report,
            "engine": engine, "preview": preview, **hint}


async def ai_merge_suggest(db: AsyncSession, worktree_project_id: int, path: str,
                           hunk: dict | None = None, *, direction: str = _DIR_TO_MAIN,
                           model_id: int | None = None, repo: str = "") -> dict:
    """针对某文件（或某个冲突块）给出 AI 合并建议。

    - `model_id`：用户在合并弹窗中自选的模型（可为任意供应商下的模型）；不传时
      回退到服务端默认 provider，再回退到库中第一个启用的模型。
    - 失败时返回 ok=False 并带可读原因，前端据此提示"AI 建议不可用，请手动解决"。
    """
    try:
        blobs = await merge_file_blobs(db, worktree_project_id, path, direction=direction, repo=repo)
    except ValueError as e:
        return {"ok": False, "error": str(e)}

    ours = blobs.get("ours") or ""
    theirs = blobs.get("theirs") or ""
    base = blobs.get("base") or ""

    # 仅把冲突块（或整个文件）送模型，控制 token
    focus = ""
    if hunk and isinstance(hunk, dict):
        focus = (
            f"【仅处理此冲突块】\n"
            f"主工作区(ours)：\n{hunk.get('ours', '')}\n"
            f"工作树(theirs)：\n{hunk.get('theirs', '')}\n"
        )

    prompt = (
        "你是代码合并助手。下面是同一个文件的三个版本：共同祖先(base)、"
        "主工作区(ours)、工作树(theirs)。请给出**合并后的完整内容**，"
        "保留双方的有效改动、消除冲突标记，不要添加解释文字。\n\n"
        f"{focus}"
        f"--- base ---\n{base[:6000]}\n\n"
        f"--- ours ---\n{ours[:6000]}\n\n"
        f"--- theirs ---\n{theirs[:6000]}\n"
    )

    try:
        from app.models.base import resolve_reasoning
        from app.models.registry import get_model_registry
        from app.models.schemas import ChatMessage, ChatRequest
        from sqlalchemy import select as _select

        from app.persistence.models.model_reg import Model

        registry = get_model_registry()
        provider = None
        model_name = ""
        # 1) 用户显式指定模型：按其供应商/凭据解析（这就是"自己选供应商的模型"）
        if model_id:
            row = await db.get(Model, model_id)
            if row is None:
                return {"ok": False, "error": f"模型不存在: #{model_id}"}
            provider, reason = await registry.get_provider_for_model(db, row)
            if provider is None:
                return {"ok": False, "error": f"所选模型不可用（{reason}），请在模型设置中检查该供应商"}
            model_name = getattr(row, "name", "") or ""
        # 2) 未指定：服务端默认 provider
        if provider is None:
            provider = registry.get_default_provider()
        # 3) 兜底：库中第一个启用且可用的模型
        if provider is None:
            res = await db.execute(
                _select(Model).where(Model.is_active == True).order_by(Model.id.asc())  # noqa: E712
            )
            for row in res.scalars().all():
                p, _reason = await registry.get_provider_for_model(db, row)
                if p is not None:
                    provider, model_name = p, (getattr(row, "name", "") or "")
                    break
        if provider is None:
            return {"ok": False, "error": "未配置可用模型，无法生成 AI 建议。请在「设置 → 模型」中添加模型后重试"}

        # plan-53-258 R4: AI 合并建议同样携带用户配置的思考深度
        _effort, _thinking = resolve_reasoning(provider)
        request = ChatRequest(
            messages=[ChatMessage(role="user", content=prompt)],
            model=model_name,
            temperature=0.0,
            reasoning_effort=_effort,
            thinking=_thinking,
        )
        resp = await provider.chat(request)
        merged = (resp.content or "").strip()
        if not merged:
            return {"ok": False, "error": "AI 未返回内容"}
        # 去掉模型可能包裹的代码围栏，直接给可用的文件内容
        if merged.startswith("```"):
            lines = merged.splitlines()
            if len(lines) >= 2 and lines[-1].strip().startswith("```"):
                merged = "\n".join(lines[1:-1])
        return {"ok": True, "suggestion": merged, "model": model_name}
    except Exception as e:  # noqa: BLE001 —— 建议失败不应影响合并主流程
        logger.warning("[worktree] AI 合并建议失败 path=%s", path, exc_info=True)
        return {"ok": False, "error": f"AI 建议失败: {e}"}
