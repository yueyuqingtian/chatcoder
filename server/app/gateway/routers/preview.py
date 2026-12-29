"""plan-20261103-attachment-preview → plan-20261213-md-attachments：
受控资源入口，每次请求重新校验来源，支持会话/协作消息中明确引用的本机文件预览。"""
import re
from pathlib import Path
from urllib.parse import unquote

from fastapi import APIRouter, Depends, HTTPException, Query, Response
from fastapi.responses import FileResponse, JSONResponse
from sqlalchemy import select
from sqlalchemy.ext.asyncio import AsyncSession
from starlette.concurrency import run_in_threadpool

from app.persistence.database import get_db
from app.persistence.models.message import Message, Session
from app.services import project_service, spreadsheet_preview
from app.services.preview_service import (
    TEXT_LIMIT,
    check_office,
    decode_text,
    extract_local_ref_paths,
    guess_preview_mime,
    initial_tree,
    iter_payload_strings,
    list_children,
    matches_local_path,
    normalize_local_ref,
    preview_kind,
    safe_project_path,
)

# 预览对象是磁盘上随时会被 AI 工具/外部编辑器改写的文件：同一 URL 绝不能复用旧内容。
# 前端还会按 mtime_ns 给 URL 加版本号，这里的响应头用于兜底（含未带版本号的入口）。
PREVIEW_CACHE_HEADERS = {"Cache-Control": "no-cache, must-revalidate"}


def _no_cache(response: Response) -> None:
    response.headers.update(PREVIEW_CACHE_HEADERS)


router = APIRouter(prefix="/preview", tags=["preview"], dependencies=[Depends(_no_cache)])


async def _is_cited_in_room(
    db: AsyncSession, room_id: int, round_id: int | None, target: Path
) -> bool:
    """校验目标路径是否被当前协作房间的活跃轮次或历史轮次明确引用。"""
    from app.persistence.models.collaboration import Round
    from app.services.collaboration import runtime

    def _matches_payload(payload: object) -> bool:
        for text in iter_payload_strings(payload):
            for cand in extract_local_ref_paths(text):
                if matches_local_path(cand, target):
                    return True
        return False

    live = runtime.active.get(room_id)
    if live is not None and _matches_payload(live.snapshot()):
        return True

    if round_id is not None:
        row = await db.get(Round, round_id)
        if row is not None and row.room_id == room_id and _matches_payload([row.prompt, row.jobs]):
            return True

    stmt = (
        select(Round.prompt, Round.jobs)
        .where(Round.room_id == room_id)
        .order_by(Round.id.desc())
        .limit(120)
    )
    rows = (await db.execute(stmt)).all()
    return any(_matches_payload([prompt, jobs]) for prompt, jobs in rows)


async def _is_cited_in_session(db: AsyncSession, session_id: int, target: Path) -> bool:
    """校验目标路径是否被常规会话的进行中缓冲或历史消息明确引用。"""
    from app.persistence import write_behind

    def _matches_payload(payload: object) -> bool:
        for text in iter_payload_strings(payload):
            for cand in extract_local_ref_paths(text):
                if matches_local_path(cand, target):
                    return True
        return False

    for item in list(write_behind.queue._queue):
        if item.session_id == session_id and _matches_payload(item.payload):
            return True

    stmt = (
        select(Message.content)
        .where(Message.session_id == session_id, Message.deleted.is_(False))
        .order_by(Message.id.desc())
        .limit(240)
    )
    rows = (await db.execute(stmt)).all()
    return any(_matches_payload(msg_content) for (msg_content,) in rows)


async def _resolve_local_ref(
    db: AsyncSession,
    *,
    room_id: int | None,
    round_id: int | None,
    session_id: int | None,
    path: str,
    relative: str,
) -> Path:
    """plan-20261213-md-attachments：受控解析消息中引用的本机文件，绝不开放任意未引用路径。"""
    if (room_id is None) == (session_id is None):
        raise HTTPException(400, "本地引用必须明确归属协作房间或常规会话")
    norm = normalize_local_ref(path)
    if not norm:
        raise HTTPException(400, "非法的本地文件路径")
    candidate = Path(norm)
    if not candidate.is_absolute():
        raise HTTPException(400, "本地引用必须提供绝对路径")
    try:
        target = candidate.resolve()
    except OSError as exc:
        raise HTTPException(400, "无法解析本地路径") from exc
    if not target.exists():
        raise HTTPException(404, "文件不存在")
    if not target.is_file():
        raise HTTPException(400, "仅支持预览文件，不支持目录")

    from app.gateway.routers.upload import uploads_root

    uploads = uploads_root().resolve()
    authorized = False

    if room_id is not None:
        from app.persistence.models.collaboration import Room

        room = await db.get(Room, room_id)
        if room is None:
            raise HTTPException(404, "协作会话不存在")
        project = await project_service.get_project(db, room.project_id)
        if project and project.path:
            try:
                if target.is_relative_to(Path(project.path).resolve()):
                    authorized = True
            except OSError:
                pass
        if not authorized:
            try:
                if target.is_relative_to(uploads):
                    authorized = True
            except OSError:
                pass
        if not authorized:
            authorized = await _is_cited_in_room(db, room_id, round_id, target)
    else:
        assert session_id is not None
        session = await db.get(Session, session_id)
        if session is None:
            raise HTTPException(404, "会话不存在")
        root_str = session.worktree_path
        if not root_str and session.project_id is not None:
            project = await project_service.get_project(db, session.project_id)
            root_str = project.path if project else None
        if root_str:
            try:
                if target.is_relative_to(Path(root_str).resolve()):
                    authorized = True
            except OSError:
                pass
        if not authorized:
            try:
                if target.is_relative_to(uploads):
                    authorized = True
            except OSError:
                pass
        if not authorized:
            authorized = await _is_cited_in_session(db, session_id, target)

    if not authorized:
        raise HTTPException(403, "路径未在当前会话或协作中引用，拒绝访问")

    if relative:
        rel_clean = unquote(relative).replace("\\", "/")
        try:
            parent_root = target.parent.resolve()
            rel_target = (parent_root / rel_clean).resolve()
            rel_target.relative_to(parent_root)
        except (ValueError, OSError) as exc:
            raise HTTPException(403, "关联资源不能越出所在目录") from exc
        if not rel_target.is_file():
            raise HTTPException(404, "关联资源不存在")
        return rel_target
    return target


async def resource(source: str, session_id: int | None = None, project_id: int | None = None,
                   room_id: int | None = None, round_id: int | None = None,
                   message_id: int | None = None, file_id: str | None = None,
                   path: str = "", relative: str = "", filename: str = "",
                   db: AsyncSession = Depends(get_db)) -> Path:
    # 这里只有路径授权；归还本请求开启的连接后，才解析文件和编码响应。
    opened_here = not db.in_transaction()
    try:
        return await _resolve_resource(source, session_id, project_id, room_id, round_id,
                                       message_id, file_id, path, relative, filename, db)
    finally:
        if opened_here and db.in_transaction():
            await db.close()


async def _resolve_resource(source, session_id, project_id, room_id, round_id,
                            message_id, file_id, path, relative, filename, db: AsyncSession) -> Path:
    # plan-20261103-preview-polish：草稿尚无消息，沿用上传下载的边界，仅开放上传副本。
    if source == "upload":
        if not file_id or not re.fullmatch(r"[0-9a-fA-F]{8,32}", file_id):
            raise HTTPException(400, "非法附件标识")
        if not filename or filename in {".", ".."} or any(c in filename for c in ("/", "\\", ":", "\x00")):
            raise HTTPException(400, "非法附件名称")
        if relative:
            raise HTTPException(403, "未发送附件不支持访问其他关联文件")
        from app.gateway.routers.upload import uploads_root
        target = safe_project_path(uploads_root(), f"{file_id}/{filename}")
        if not target.is_file():
            raise HTTPException(404, "上传附件不存在或已被清理")
        return target
    if source == "local_ref":
        return await _resolve_local_ref(
            db,
            room_id=room_id,
            round_id=round_id,
            session_id=session_id,
            path=path,
            relative=relative,
        )
    if source == "collaboration":
        if session_id is not None:
            raise HTTPException(400, "不能混用会话标识")
        return _within_workspace(await _room_workspace(db, room_id, project_id), path, relative)
    if session_id is None:
        raise HTTPException(400, "缺少会话标识")
    session = await db.get(Session, session_id)
    if session is None:
        raise HTTPException(404, "会话不存在")
    if source == "attachment":
        if not file_id:
            raise HTTPException(400, "缺少附件标识")
        message = await db.get(Message, message_id) if message_id is not None else None
        if message is None or message.session_id != session_id or message.deleted:
            raise HTTPException(404, "消息附件不存在")
        attachments = (message.content or {}).get("attachments", [])
        att = next((a for a in attachments if isinstance(a, dict) and a.get("file_id") == file_id), None)
        if att is None:
            raise HTTPException(404, "消息附件不存在")
        if relative:
            name = unquote(relative).replace("\\", "/")
            if "/" in name or name in {".", ".."}:
                raise HTTPException(403, "附件仅支持当前消息中明确关联的资源")
            att = next((a for a in attachments if isinstance(a, dict) and a.get("filename") == name), None)
            if att is None:
                raise HTTPException(404, "关联附件不存在")
        from app.gateway.routers.upload import uploads_root
        target = safe_project_path(uploads_root(), str(att.get("path", "")))
        if not target.is_file():
            raise HTTPException(404, "附件副本已不存在")
        return target
    if source != "project":
        raise HTTPException(400, "未知资源来源")
    if project_id != session.project_id:
        raise HTTPException(403, "项目不属于当前会话")
    project = await project_service.get_project(db, project_id)
    if project is None:
        raise HTTPException(404, "项目不存在")
    root = Path(session.worktree_path or project.path)
    return _within_workspace(root, path, relative)


async def _room_workspace(db: AsyncSession, room_id: int | None, project_id: int | None) -> Path:
    # plan-20261213-files-unified：常规会话和协作房间的 ID 可能相同；不借用其他会话的工作树。
    from app.persistence.models.collaboration import Room
    from app.persistence.models.project import Project

    if room_id is None or project_id is None:
        raise HTTPException(400, "缺少协作房间或项目")
    # 只取授权关系和目录，不加载成员、上下文、规则文档等与预览无关的列。
    query = (select(Room.project_id, Project.path)
             .outerjoin(Project, Project.id == Room.project_id)
             .where(Room.id == room_id))
    row = (await db.execute(query)).one_or_none()
    if row is None:
        raise HTTPException(404, "协作会话不存在")
    if row[0] != project_id:
        raise HTTPException(403, "项目不属于此协作会话")
    if not row[1] or not await run_in_threadpool(Path(row[1]).is_dir):
        raise HTTPException(404, "项目目录不存在")
    return Path(row[1])


def _within_workspace(root: Path, path: str, relative: str) -> Path:
    target = safe_project_path(root, path)
    if relative:
        from urllib.parse import unquote
        target = safe_project_path(root, str(target.parent / unquote(relative)))
    if not target.exists():
        raise HTTPException(404, "文件或目录不存在")
    return target


@router.get("/comparison")
async def comparison(project_id: int, room_id: int, path: str = Query(..., min_length=1, max_length=2048),
                     staged: bool = False, db: AsyncSession = Depends(get_db)):
    from app.services.collaboration_review import comparison as read_comparison
    from app.services.git_service import GitError

    opened_here = not db.in_transaction()
    try:
        root = await _room_workspace(db, room_id, project_id)
    finally:
        # 仅归还本次授权读取新开的连接，不干预调用者传入的在途事务。
        if opened_here:
            await db.close()
    try:
        return await read_comparison(root, path, staged)
    except GitError as error:
        raise HTTPException(409, str(error)) from error


@router.get("/slides")
async def slides(target: Path = Depends(resource)):
    from app.services.presentation_preview import presentation

    return await run_in_threadpool(presentation, target)


@router.get("/location")
async def location(target: Path = Depends(resource)):
    # 外部打开只需要经过来源和路径校验的绝对地址，不解码、传输整份文档。
    return {"path": target.as_posix()}


@router.get("/stat")
async def stat_resource(
    source: str,
    session_id: int | None = None,
    project_id: int | None = None,
    room_id: int | None = None,
    round_id: int | None = None,
    message_id: int | None = None,
    file_id: str | None = None,
    path: str = "",
    relative: str = "",
    filename: str = "",
    db: AsyncSession = Depends(get_db),
):
    """plan-20261213-md-attachments：轻量存在性与类型探测，不读正文，未命中/无权统一返回 exists=False。"""
    try:
        target = await resource(
            source=source,
            session_id=session_id,
            project_id=project_id,
            room_id=room_id,
            round_id=round_id,
            message_id=message_id,
            file_id=file_id,
            path=path,
            relative=relative,
            filename=filename,
            db=db,
        )
    except HTTPException:
        return {"exists": False, "is_dir": False, "kind": "missing", "name": "", "path": "", "size": 0}
    is_dir = target.is_dir()
    kind = "directory" if is_dir else preview_kind(target)
    size = 0
    mtime_ns = None
    if not is_dir:
        try:
            st = target.stat()
            size = st.st_size
            mtime_ns = st.st_mtime_ns
        except OSError:
            return {"exists": False, "is_dir": False, "kind": "missing", "name": "", "path": "", "size": 0}
    return {
        "exists": True,
        "is_dir": is_dir,
        "kind": kind,
        "name": target.name,
        "path": target.as_posix(),
        "size": size,
        "mtime_ns": mtime_ns,
    }


@router.get("/resource")
async def resolve_resource(target: Path = Depends(resource)):
    kind = "directory" if target.is_dir() else preview_kind(target)
    result = {"name": target.name, "path": target.as_posix(), "kind": kind, "size": 0}
    if target.is_file():
        stat = target.stat()
        result["size"] = stat.st_size
        # 前端拿它当内容 URL 的版本号：文件被改写后 URL 随之变化，图片/PDF/Word 才会重新加载。
        result["mtime_ns"] = stat.st_mtime_ns
    if kind == "text":
        result.update(await read_text(target))
    return result


async def read_text(target: Path):
    def read():
        with target.open("rb") as f:
            data = f.read(TEXT_LIMIT + 4)
        truncated = len(data) > TEXT_LIMIT
        chunk = data[:TEXT_LIMIT]
        return {"content": decode_text(chunk, truncated), "truncated": truncated}
    try:
        return await run_in_threadpool(read)
    except PermissionError:
        raise HTTPException(403, "没有权限读取此文件")


@router.get("/text")
async def text(target: Path = Depends(resource)):
    if not target.is_file():
        raise HTTPException(400, "此路径是目录")
    return await read_text(target)


@router.get("/content")
async def content(download: bool = False, target: Path = Depends(resource)):
    if not target.is_file():
        raise HTTPException(400, "此路径是目录")
    if not download and preview_kind(target) == "word":
        check_office(target)
    mime = guess_preview_mime(target)
    ext = target.suffix.lower()
    # HTML/JS 等活动内容只作为下载提供；SVG 在 sandbox + default-src 'none' 下允许 <img> 内联渲染。
    if ext in {".html", ".htm", ".js"}:
        download = True
    csp = "default-src 'none'" if ext == ".pdf" else "sandbox; default-src 'none'"
    return FileResponse(
        target,
        media_type=mime,
        filename=target.name,
        content_disposition_type="attachment" if download else "inline",
        headers={
            **PREVIEW_CACHE_HEADERS,
            "X-Content-Type-Options": "nosniff",
            "Content-Security-Policy": csp,
        },
    )


@router.get("/children")
async def children(
    depth: int = Query(1, ge=1, le=8),
    show_hidden: bool = Query(False),
    target: Path = Depends(resource),
):
    if not target.is_dir():
        raise HTTPException(400, "此路径不是目录")
    children_nodes = (
        await run_in_threadpool(initial_tree, target, depth, show_hidden)
        if depth > 1
        else await run_in_threadpool(list_children, target, show_hidden)
    )
    return {"path": target.as_posix(), "children": children_nodes}


@router.get("/workbook")
async def workbook(target: Path = Depends(resource)):
    return await run_in_threadpool(spreadsheet_preview.metadata, target)


def _region_response(path: Path, sheet: str, row: int, col: int, rows: int,
                     cols: int, sparse: bool) -> JSONResponse:
    # 区域只含 JSON 基础值。避免事件循环逐项重建至多一万个样式对象。
    window = spreadsheet_preview.region(path, sheet, row, col, rows, cols, sparse=sparse)
    return JSONResponse(window, headers=PREVIEW_CACHE_HEADERS)


@router.get("/region")
async def region(sheet: str, row: int = Query(0, ge=0), col: int = Query(0, ge=0),
                 rows: int = Query(200, ge=1, le=200), cols: int = Query(50, ge=1, le=50),
                 target: Path = Depends(resource), sparse: bool = False):
    return await run_in_threadpool(_region_response, target, sheet, row, col, rows, cols, sparse)
