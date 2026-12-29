"""plan-20261103-attachment-preview → plan-20261213-md-attachments：
预览独立于 AI 文本提取，保留来源边界，扩展多媒体识别与受控本地引用解析。"""
import codecs
import mimetypes
import os
import re
import zipfile
from collections import deque
from collections.abc import Iterator
from pathlib import Path
from urllib.parse import unquote

from fastapi import HTTPException

TEXT_LIMIT = 512 * 1024
OFFICE_LIMIT = 10 * 1024 * 1024
INITIAL_TREE_NODE_BUDGET = 5000

# plan-771-3177：统一隐藏文件与重型目录过滤口径，list_children 与 initial_tree 共用。
DEFAULT_IGNORED_DIRS = frozenset({
    "node_modules", "__pycache__", ".git", ".venv", "venv",
    "dist", "build", "target", ".next", ".nuxt",
    ".pytest_cache", ".ruff_cache", ".mypy_cache", ".cache",
})


def is_hidden_entry(name: str, is_dir: bool = False) -> bool:
    """判断目录项在 show_hidden=False 时是否应隐藏。"""
    if name.startswith("."):
        return True
    if is_dir and name in DEFAULT_IGNORED_DIRS:
        return True
    return False


def safe_project_path(root: Path, path: str) -> Path:
    root = root.resolve()
    # Windows 的反斜杠在 Linux 测试中也按目录分隔符处理。
    candidate = Path(path.replace("\\", "/"))
    target = (root / candidate).resolve()
    try:
        target.relative_to(root)
    except ValueError:
        raise HTTPException(403, "路径位于当前项目之外")
    return target


# 保留原判定（0x00–0x07）；整段扫描在正则引擎内完成，不按字节进入 Python。
_CONTROL_BYTES = re.compile(rb"[\x01-\x07]")


def decode_text(data: bytes, truncated: bool = False) -> str:
    encodings = ("utf-16",) if data.startswith((codecs.BOM_UTF16_LE, codecs.BOM_UTF16_BE)) else ("utf-8-sig", "gb18030")
    if encodings[0] != "utf-16" and (b"\x00" in data or _CONTROL_BYTES.search(data)):
        raise HTTPException(415, "该文件为二进制文件，暂不支持文本预览")
    for encoding in encodings:
        try:
            return codecs.getincrementaldecoder(encoding)().decode(data, final=not truncated)
        except UnicodeError:
            pass
    raise HTTPException(415, "无法识别文本编码")


IMAGE_EXTS = frozenset({
    ".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".svg", ".avif", ".jfif",
})
VIDEO_EXTS = frozenset({".mp4", ".webm", ".mov", ".m4v", ".ogv"})
AUDIO_EXTS = frozenset({".mp3", ".wav", ".ogg", ".m4a", ".flac", ".aac", ".opus"})
UNSUPPORTED_EXTS = frozenset({
    ".doc", ".ppt", ".pps", ".pptm", ".ppsm",
    ".exe", ".msi", ".dll", ".so", ".dylib",
    ".zip", ".7z", ".rar", ".tar", ".gz", ".tgz", ".bz2", ".xz",
    ".dmg", ".iso", ".wasm",
    ".ttf", ".otf", ".woff", ".woff2",
    ".db", ".sqlite", ".sqlite3", ".pyc", ".class", ".jar",
    ".mkv", ".avi", ".heic", ".heif",
})
_MIME_OVERRIDES = {
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".bmp": "image/bmp",
    ".jfif": "image/jpeg",
    ".mp4": "video/mp4",
    ".m4v": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".ogv": "video/ogg",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".aac": "audio/aac",
    ".opus": "audio/opus",
}


def guess_preview_mime(path: Path) -> str:
    ext = path.suffix.lower()
    if ext in _MIME_OVERRIDES:
        return _MIME_OVERRIDES[ext]
    return mimetypes.guess_type(path.name)[0] or "application/octet-stream"


def preview_kind(path: Path) -> str:
    ext = path.suffix.lower()
    if ext == ".docx":
        return "word"
    if ext in {".pptx", ".ppsx"}:
        return "presentation"
    if ext in {".xlsx", ".xls", ".csv", ".tsv"}:
        return "spreadsheet"
    if ext == ".pdf":
        return "pdf"
    if ext in IMAGE_EXTS:
        return "image"
    if ext in VIDEO_EXTS:
        return "video"
    if ext in AUDIO_EXTS:
        return "audio"
    if ext in UNSUPPORTED_EXTS:
        return "unsupported"
    mime = mimetypes.guess_type(path.name)[0] or ""
    if mime.startswith("image/"):
        return "image"
    if mime.startswith("video/"):
        return "video"
    if mime.startswith("audio/"):
        return "audio"
    return "text"


_WIN_DRIVE_RE = re.compile(r"^[A-Za-z]:[\\/]")
_LINE_SUFFIX_RE = re.compile(r":\d+(?::\d+)?(?:-\d+(?::\d+)?)?$")
_MD_DEST_RE = re.compile(r"\]\((<[^>\r\n]+>|(?:[^()\r\n]|\([^()\r\n]*\))+)\)")
_MD_REF_DEF_RE = re.compile(r"^\s{0,3}\[[^\]]+\]:\s*(.+)$", re.MULTILINE)
_HTML_ATTR_RE = re.compile(r"""(?:src|href)\s*=\s*["']([^"'\r\n]+)["']""", re.IGNORECASE)
_FILE_URI_RE = re.compile(r"file://[^\s<>\"'()\[\]`]+", re.IGNORECASE)
_WIN_ABS_RE = re.compile(r"""(?<![A-Za-z0-9_])([A-Za-z]:[\\/][^\s<>"'`\r\n]+)""")
_POSIX_ABS_RE = re.compile(
    r"""(?<![A-Za-z0-9_])(/(?:tmp|var|private|Users|home|opt|mnt|data|srv|root)/[^\s<>"'`\r\n]+)"""
)


def _strip_md_title(dest: str) -> str:
    """去掉 Markdown 链接目标尾部可选标题，如 `path/to/a.png \"说明\"`。"""
    text = dest.strip()
    if text.startswith("<") and text.endswith(">"):
        return text[1:-1].strip()
    m = re.match(r"""^(.+?)\s+(?:"[^"]*"|'[^']*')\s*$""", text)
    return m.group(1).strip() if m else text


def normalize_local_ref(raw: str) -> str:
    """plan-20261213-md-attachments：归一化 Markdown 本地路径/file URI，拒绝控制字符与 UNC。"""
    if not raw or not isinstance(raw, str):
        return ""
    value = raw.strip()
    if len(value) >= 2 and value[0] == "<" and value[-1] == ">":
        value = value[1:-1].strip()
    if not value or any(c in value for c in ("\r", "\n", "\x00")):
        return ""
    lower = value.lower()
    if lower.startswith(("http://", "https://", "mailto:", "javascript:", "vbscript:", "data:")):
        return ""
    # 先剥离 URI 片段与查询串（#L12-L34 / ?v=1），再做百分号解码，避免 %23 被误删。
    if "#" in value:
        value = value.split("#", 1)[0]
    if "?" in value:
        value = value.split("?", 1)[0]
    if value.lower().startswith("file://"):
        rest = value[7:]
        if rest.lower().startswith("localhost/"):
            rest = rest[9:]
        elif not rest.startswith("/") and not _WIN_DRIVE_RE.match(rest):
            # 拒绝 file://remote-host/share 形式远程 UNC 路径
            return ""
        value = rest
    value = unquote(value).strip()
    if not value or any(c in value for c in ("\r", "\n", "\x00")):
        return ""
    # 拒绝 UNC 网络共享路径（\\host\share 或 //host/share，排除 Windows 长路径前缀 \\?\）
    if value.startswith(("\\\\?\\", "//?/")):
        value = value[4:]
    elif value.startswith(("\\\\", "//")):
        return ""
    value = value.replace("\\", "/")
    if re.match(r"^/[A-Za-z]:/", value):
        value = value[1:]
    # 剥离尾部的 :line / :line:col 锚点（保留盘符冒号）
    prefix = value[:2] if len(value) >= 2 and value[1] == ":" else ""
    body = value[2:] if prefix else value
    body = _LINE_SUFFIX_RE.sub("", body)
    value = prefix + body
    if not value:
        return ""
    return value


def extract_local_ref_paths(text: str) -> list[str]:
    """从消息/工具正文提取可能被引用的本地文件路径（规范化去重）。"""
    if not text or not isinstance(text, str):
        return []
    found: list[str] = []
    seen: set[str] = set()

    def add(raw: str) -> None:
        cleaned = _strip_md_title(raw).rstrip(".,;:")
        norm = normalize_local_ref(cleaned)
        if not norm:
            return
        key = os.path.normcase(norm)
        if key not in seen:
            seen.add(key)
            found.append(norm)

    for m in _MD_DEST_RE.finditer(text):
        add(m.group(1))
    for m in _MD_REF_DEF_RE.finditer(text):
        add(m.group(1))
    for m in _HTML_ATTR_RE.finditer(text):
        add(m.group(1))
    for m in _FILE_URI_RE.finditer(text):
        add(m.group(0))
    for m in _WIN_ABS_RE.finditer(text):
        add(m.group(1).rstrip(")]}>\"'"))
    for m in _POSIX_ABS_RE.finditer(text):
        add(m.group(1).rstrip(")]}>\"'"))
    return found


def iter_payload_strings(value: object, *, _depth: int = 0) -> Iterator[str]:
    """安全遍历 JSON/消息结构中的文本字段，供引用校验使用。"""
    if _depth > 8 or value is None:
        return
    if isinstance(value, str):
        if value:
            yield value
        return
    if isinstance(value, dict):
        for v in value.values():
            yield from iter_payload_strings(v, _depth=_depth + 1)
    elif isinstance(value, (list, tuple)):
        for item in value:
            yield from iter_payload_strings(item, _depth=_depth + 1)


def matches_local_path(candidate: str, target_resolved: Path) -> bool:
    """判断提取出的候选路径是否与目标规范路径指向同一文件。"""
    if not candidate:
        return False
    target_key = os.path.normcase(str(target_resolved))
    try:
        cand_path = Path(candidate)
        if not cand_path.is_absolute():
            return False
        if os.path.normcase(str(cand_path.resolve())) == target_key:
            return True
    except OSError:
        return False
    return False


def check_office(path: Path, *, snapshot: bytes | None = None):
    from io import BytesIO

    if (len(snapshot) if snapshot is not None else path.stat().st_size) > OFFICE_LIMIT:
        raise HTTPException(413, "文件超过 10MB 预览上限")
    if path.suffix.lower() in {".xlsx", ".docx"}:
        try:
            with zipfile.ZipFile(path if snapshot is None else BytesIO(snapshot)) as archive:
                if sum(i.file_size for i in archive.infolist()) > 100 * 1024 * 1024:
                    raise HTTPException(413, "文档解压后过大，无法预览")
        except zipfile.BadZipFile:
            raise HTTPException(422, "文档已损坏或加密，无法预览")


def _scan_children(path: Path, show_hidden: bool, limit: int | None = None):
    try:
        out = []
        for p in path.iterdir():
            is_dir = p.is_dir()
            if not show_hidden and is_hidden_entry(p.name, is_dir=is_dir):
                continue
            if limit is not None and len(out) >= limit:
                return None
            out.append({
                "name": p.name,
                "path": p.as_posix(),
                "type": "dir" if is_dir else "file",
                "children": None,
            })
        return sorted(out, key=lambda node: (node["type"] != "dir", node["name"].lower()))
    except PermissionError:
        raise HTTPException(403, "没有权限读取此目录")


def list_children(path: Path, show_hidden: bool = False):
    return _scan_children(path, show_hidden) or []


def initial_tree(root: Path, depth: int, show_hidden: bool = False):
    """plan-20261121-file-tree-settings：只预读能完整返回的分支，根目录始终完整。"""
    root_resolved = root.resolve()
    result = list_children(root, show_hidden=show_hidden) if depth > 0 else []
    remaining = INITIAL_TREE_NODE_BUDGET - len(result)
    seen = {root_resolved}

    def candidates(nodes, level):
        if level > 0:
            for node in nodes:
                if node["type"] == "dir" and node["name"] not in DEFAULT_IGNORED_DIRS:
                    yield node, level

    queue = deque(candidates(result, depth - 1))
    while queue and remaining > 0:
        node, level = queue.popleft()
        path = Path(node["path"])
        try:
            resolved = path.resolve()
            if resolved in seen or not resolved.is_relative_to(root_resolved):
                continue
            children = _scan_children(path, show_hidden, limit=remaining)
        except (OSError, RuntimeError, HTTPException):
            # 子目录消失或无法访问时，仍保留其同级项；手动打开会得到具体错误。
            continue
        seen.add(resolved)
        if children is None:
            continue
        node["children"] = children
        remaining -= len(children)
        queue.extend(candidates(children, level - 1))
    return result
