"""上传附件的元信息和有界文件读写。"""
import mimetypes
import re
from pathlib import Path
from urllib.parse import quote

from anyio import CapacityLimiter, to_thread

from app.core.config import settings
from app.services.doc_parser import is_document, is_image, is_spreadsheet, is_text

_FILE_ID = re.compile(r"[0-9a-f]{16}")
_attachment_io = CapacityLimiter(4)


async def run_attachment_io(fn, *args):
    return await to_thread.run_sync(fn, *args, limiter=_attachment_io)


def uploads_root() -> Path:
    root = Path(settings.uploads_dir).resolve()
    root.mkdir(parents=True, exist_ok=True)
    return root


def valid_filename(filename: str) -> bool:
    return bool(
        filename and filename not in {".", ".."}
        and not any(ord(c) < 32 for c in filename)
        and not any(c in filename for c in ("/", "\\", ":", "\x00"))
    )


_FALLBACK_MIME = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".jfif": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".aac": "audio/aac",
    ".opus": "audio/opus",
    ".webm": "audio/webm",
}


def guess_upload_mime(filename: str) -> str:
    # plan-20261213-collab-queue-attachments：Windows 注册表常缺 .webp/.avif/.m4a 等映射。
    suffix = Path(filename).suffix.lower()
    return (
        _FALLBACK_MIME.get(suffix)
        or mimetypes.guess_type(filename)[0]
        or "application/octet-stream"
    )


def describe_upload(file_id: str, filename: str, size: int) -> dict:
    kinds = (("image", is_image), ("spreadsheet", is_spreadsheet),
             ("document", is_document), ("text", is_text))
    return {
        "file_id": file_id,
        "filename": filename,
        "path": f"{file_id}/{filename}",
        "url": f"/api/uploads/{file_id}/{quote(filename)}",
        "size": size,
        "mime_type": guess_upload_mime(filename),
        "type": next((kind for kind, matches in kinds if matches(filename)), "file"),
    }


def resolve_upload(reference: dict) -> dict:
    file_id, filename = reference.get("file_id"), reference.get("filename")
    if not isinstance(file_id, str) or not _FILE_ID.fullmatch(file_id):
        raise ValueError("上传文件编号无效")
    if not isinstance(filename, str) or not valid_filename(filename):
        raise ValueError("上传文件名无效")
    root = uploads_root()
    path = root / file_id / filename
    try:
        if path.resolve() == path and path.is_file():
            return describe_upload(file_id, filename, path.stat().st_size)
    except OSError:
        pass
    raise ValueError(f"附件「{filename}」已不可用，请重新上传")


def resolve_turn_uploads(references: list[dict]) -> list[dict]:
    """只信上传目录中的真实文件；丢弃来自浏览器和旧草稿的绝对路径、URL、类型和大小。"""
    result = {}
    for ref in references:
        item = resolve_upload(ref)
        result[item["file_id"]] = item
    return list(result.values())


async def checked_uploads(references: list[dict]) -> list[dict]:
    from fastapi import HTTPException

    if not references:
        return []
    try:
        return await run_attachment_io(resolve_turn_uploads, references)
    except ValueError as exc:
        raise HTTPException(422, str(exc)) from exc
