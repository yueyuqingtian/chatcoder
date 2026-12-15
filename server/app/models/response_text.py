"""移除模型回显的出站上下文标记。"""
from typing import Any

ZERO_WIDTH_CHAR = "\u200b"


def strip_context_marker(text: str) -> str:
    # plan-20261127-1：只清理出站使用的码点，保留 emoji 等文本的组合字符和字面转义。
    return text.replace(ZERO_WIDTH_CHAR, "")


def strip_context_markers_from_args(value: Any) -> Any:
    """清理已解码的工具参数值，保留 JSON 参数名。"""
    if isinstance(value, str):
        return strip_context_marker(value)
    if isinstance(value, dict):
        return {key: strip_context_markers_from_args(item) for key, item in value.items()}
    if isinstance(value, list):
        return [strip_context_markers_from_args(item) for item in value]
    return value
