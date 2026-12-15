"""plan-20261213-tool-arguments：只投影可展示的工具参数，不重写执行和审批载荷。"""

from __future__ import annotations

import json
import re

WRAPPERS = {
    "args",
    "arguments",
    "parameters",
    "params",
    "rawinput",
    "input",
    "toolinput",
    "function",
}
INCOMPLETE = "…（参数未完整返回）"
_KEY = re.compile(
    r"(?:password|passwd|passphrase|secret|apikey|accesskey|privatekey|token|authorization|cookie)$",
    re.I,
)
_BEARER = re.compile(r"(?i)\b(bearer|basic)\s+[^\s\"'&,;]+")
_VALUE = re.compile(
    r"""(?i)(\b(?:[\w-]{1,60}[_-])?(?:pass(?:word|wd|phrase)|secret|api[_-]?key|"""
    r"""access[_-]?key|private[_-]?key|(?:access[_-]?|refresh[_-]?)?token|authorization|cookie)"""
    r"""["']?\s*(?:[:=]\s*|\s+))(?:"[^"]*"|'[^']*'|[^\s"';&,]+)"""
)
_JSON = re.compile(r'^\s*(?:\{(?:\s*["}]|\s*$)|\[\s*(?:["{\[\]\d-]|$)|"\s*[\[{])')


def field_name(key) -> str:
    return re.sub(r"[_\s-]", "", str(key)).lower()


def masked_text(text: str) -> str:
    return _VALUE.sub(r"\1•••", _BEARER.sub(r"\1 •••", text))


def display_arguments(value, depth=0, *, unwrap=True):
    """解包协议字段而非文件内容。异常/半包等下一条完整快照，不把它当成命令。"""
    if depth > 10:
        return INCOMPLETE
    if isinstance(value, str):
        if unwrap and _JSON.match(value):
            try:
                value = json.loads(value)
            except (ValueError, RecursionError):
                return INCOMPLETE
            return display_arguments(value, depth + 1)
        return masked_text(value)
    if isinstance(value, dict):
        return {
            k: (
                "•••"
                if _KEY.search(field_name(k))
                else display_arguments(v, depth + 1, unwrap=field_name(k) in WRAPPERS)
            )
            for k, v in value.items()
        }
    if isinstance(value, list):
        result = [display_arguments(item, depth + 1, unwrap=False) for item in value[:200]]
        for i, flag in enumerate(value[: len(result) - 1]):
            if isinstance(flag, str) and flag.startswith("-") and _KEY.search(field_name(flag)):
                result[i + 1] = "•••"
        return result
    return value


def argument_fields(value):
    if not isinstance(value, dict):
        return {}
    fields = {field_name(k): v for k, v in value.items()}
    for k, v in list(fields.items()):
        if k in WRAPPERS and isinstance(v, dict):
            fields.update(argument_fields(v))
    return fields


def short_text(value) -> str:
    if not isinstance(value, str) or value == INCOMPLETE or _JSON.match(value):
        return ""
    lines = masked_text(value).strip().splitlines()
    return lines[0][:140] if lines else ""


def summarize_arguments(args, path="", *, command=False):
    fields = argument_fields(args)
    for key in ("commandline", "command", "cmd", "argv", "query", "pattern", "searchquery", "url"):
        val = fields.get(key)
        if isinstance(val, list) and all(isinstance(x, str) for x in val):
            val = " ".join(val)
        if text := short_text(val):
            return text
    if path:
        return short_text(path)
    for key in ("path", "filepath", "targetfile", "absolutepath", "directorypath", "searchpath"):
        if text := short_text(fields.get(key)):
            return text
    if isinstance(args, list) and args and all(isinstance(x, str) for x in args):
        return short_text(" ".join(args) if command else "、".join(args[:4]))
    return short_text(args)
