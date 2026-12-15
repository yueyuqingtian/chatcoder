"""plan-20261213-files-unified：有限额的只读演示文稿投影，不运行宏、不访问外部资源。"""

import base64
import io
import posixpath
import re
import zipfile
from pathlib import Path
from xml.etree import ElementTree as ET

from fastapi import HTTPException
from PIL import Image

from app.services.preview_service import check_office

P = "{http://schemas.openxmlformats.org/presentationml/2006/main}"
A = "{http://schemas.openxmlformats.org/drawingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
MB = 1024 * 1024


def _color(node, default=""):
    if node is not None:
        rgb = node.find(f"{A}solidFill/{A}srgbClr")
        if rgb is not None and re.fullmatch("[0-9A-Fa-f]{6}", rgb.get("val", "")):
            return "#" + rgb.get("val")
    return default


def _box(node):
    if node is None:
        return None
    pos, size = node.find(A + "off"), node.find(A + "ext")
    if pos is None or size is None:
        return None
    x, y, w, h = (
        int(pos.get("x", "0")),
        int(pos.get("y", "0")),
        int(size.get("cx", "0")),
        int(size.get("cy", "0")),
    )
    if min(w, h) < 1 or max(abs(x), abs(y), w, h) > 200_000_000:
        return None
    return {"x": x, "y": y, "w": w, "h": h}


def _placeholder(shape):
    ph = shape.find(f"./{P}nvSpPr/{P}nvPr/{P}ph")
    return ph.get("idx", "0") if ph is not None else None


def _read(z):
    entries = z.infolist()
    if len(entries) > 3000 or sum(p.file_size for p in entries) > 80 * MB:
        raise HTTPException(413, "演示文稿资源过多，请使用外部应用打开")
    if len({p.filename for p in entries}) != len(entries):
        raise HTTPException(422, "演示文稿包含重复的资源名称")
    remaining = 24 * MB
    media_bytes = 0
    media = {}
    xml_cache = {}

    def xml(name):
        nonlocal remaining
        if name not in xml_cache:
            entry = z.getinfo(name)
            if entry.file_size > min(remaining, 2 * MB):
                raise HTTPException(413, "文稿内容超过预览上限")
            remaining -= entry.file_size
            data = z.read(entry).decode("utf-8-sig")
            if "<!DOCTYPE" in data or "<!ENTITY" in data or "\x00" in data:
                raise HTTPException(422, "演示文稿包含不支持的 XML 内容")
            xml_cache[name] = ET.fromstring(data)
        return xml_cache[name]

    def links(name):
        folder, leaf = posixpath.split(name)
        target = posixpath.join(folder, "_rels", leaf + ".rels")
        if target not in z.namelist():
            return {}
        result = {}
        for item in xml(target):
            dest = item.get("Target", "")
            if not dest or item.get("TargetMode", "Internal") != "Internal" or ":" in dest:
                continue
            dest = posixpath.normpath(posixpath.join(folder, dest)).lstrip("/")
            if dest.startswith("ppt/"):
                result[item.get("Id")] = dest
        return result

    def picture(name):
        nonlocal media_bytes
        if name in media:
            return name
        if not name.startswith("ppt/media/") or name not in z.namelist():
            return None
        size = z.getinfo(name).file_size
        if size > 3 * MB or media_bytes + size > 6 * MB:
            return None
        media_bytes += size
        data = z.read(name)
        try:
            with Image.open(io.BytesIO(data), formats=["JPEG", "PNG"]) as image:
                if image.width * image.height > 12_000_000:
                    return None
                mime = Image.MIME[image.format]
                image.verify()
        except (Image.DecompressionBombError, OSError, SyntaxError, ValueError, KeyError):
            return None
        media[name] = f"data:{mime};base64," + base64.b64encode(data).decode("ascii")
        return name

    presentation = xml("ppt/presentation.xml")
    refs = links("ppt/presentation.xml")
    size = presentation.find(P + "sldSz")
    width, height = (
        (int(size.get("cx")), int(size.get("cy"))) if size is not None else (12192000, 6858000)
    )
    if not (1000 < width <= 100_000_000 and 1000 < height <= 100_000_000):
        raise ValueError("无效画布")
    slides = []
    sequence = presentation.findall(f"{P}sldIdLst/{P}sldId")
    if len(sequence) > 200:
        raise HTTPException(413, "文稿超过 200 页，请使用外部应用打开")
    if not sequence:
        raise HTTPException(422, "文稿中没有可查看的幻灯片")
    total_objects = 0
    for ref in sequence:
        name = refs[ref.get(R + "id")]
        if not name.startswith("ppt/slides/"):
            raise ValueError("无效页面")
        page, assets = xml(name), links(name)
        items = []
        layouts = {}
        for layout in assets.values():
            if layout.startswith("ppt/slideLayouts/") and layout in z.namelist():
                for shape in xml(layout).iter(P + "sp"):
                    ph = _placeholder(shape)
                    if ph is not None:
                        layouts[ph] = _box(shape.find(f"{P}spPr/{A}xfrm"))
                break
        bg = _color(page.find(f"./{P}cSld/{P}bg/{P}bgPr"), "#ffffff")
        tree = page.find(f"{P}cSld/{P}spTree")
        for shape in tree if tree is not None else []:
            total_objects += 1
            if total_objects > 8000:
                raise HTTPException(413, "幻灯片对象过多，请使用外部应用打开")
            props = shape.find(P + "spPr")
            box = _box(shape.find(f"{P}spPr/{A}xfrm")) or _box(shape.find(P + "xfrm"))
            if not box:
                box = layouts.get(_placeholder(shape))
            lines = [
                "".join(t.text or "" for t in para.iter(A + "t")) for para in shape.iter(A + "p")
            ]
            value = "\n".join(lines).strip()
            image_ref = shape.find(f"{P}blipFill/{A}blip")
            image = (
                picture(assets.get(image_ref.get(R + "embed"), ""))
                if image_ref is not None
                else None
            )
            fill = _color(props)
            if not value and not image and not fill:
                continue
            if not box:
                row = len(items)
                box = {
                    "x": width // 16,
                    "y": height * (1 + row * 2) // 16,
                    "w": width * 7 // 8,
                    "h": height // 8,
                }
            first = shape.find(f".//{A}rPr")
            para_props = shape.find(f".//{A}pPr")
            align = para_props.get("algn") if para_props is not None else None
            points = int(first.get("sz", 2000)) if first is not None else 2000
            items.append(
                {
                    **box,
                    "text": value[:12000],
                    "fill": fill,
                    "font": min(max(points, 600), 12000) * 127,
                    "bold": first is not None and first.get("b") in ("1", "true"),
                    "color": _color(first, "#172033"),
                    "image": image,
                    "align": {"r": "right", "ctr": "center"}.get(align, "left"),
                }
            )
        slides.append({"items": items, "background": bg})
    return {"width": width, "height": height, "slides": slides, "media": media}


def presentation(path: Path):
    if path.suffix.lower() not in {".pptx", ".ppsx"} or not path.is_file():
        raise HTTPException(415, "该格式暂不支持幻灯片预览")
    check_office(path)
    try:
        with zipfile.ZipFile(path) as z:
            return _read(z)
    except (
        zipfile.BadZipFile,
        ET.ParseError,
        OSError,
        TypeError,
        ValueError,
        RuntimeError,
        NotImplementedError,
        KeyError,
    ) as exc:
        raise HTTPException(422, "文稿已损坏、加密，或不支持此文稿结构") from exc
