"""后台任务的内存元数据、按会话读取索引和增量输出窗口。"""

import asyncio
import time
from collections import deque
from collections.abc import Iterator, MutableMapping, ValuesView
from typing import Any


# 以字符计，不把 Unicode 多字节序列截成无效文本。
_MAX_BUFFER_CHARS = 64 * 1024
_BLOCK_CHARS = 4096


class _BgEntry:
    """单个后台进程的注册条目。"""

    __slots__ = ("shell_id", "proc", "command", "cwd", "session_id",
                 "started_at", "buffer", "_buffered_chars", "total_chars", "returncode", "finished_at",
                 "turn_id", "on_exit", "notified", "stopped_by", "observed", "start_task",
                 "stdin_open", "write_baseline")

    def __init__(self, shell_id: str, proc: asyncio.subprocess.Process,
                 command: str, cwd: str | None, session_id: int,
                 turn_id: int | None = None, on_exit=None,
                 started_at: float | None = None) -> None:
        self.shell_id = shell_id
        self.proc = proc
        # plan-693-2868 v3：启动时是否保留了 stdin 管道（terminal_exec 默认不保留，
        # 只有宿主桥 exec.start 传 stdin_pipe=True 才有）。写成功后保持 True，
        # 显式 eof 或管道断开后置 False——避免对已关闭的写端重复 close 抛底层异常。
        self.stdin_open = getattr(proc, "stdin", None) is not None
        self.command = command
        self.cwd = cwd or ""
        self.session_id = session_id
        self.started_at = started_at or time.time()
        # plan-20261020-bgtask：谁终止了它（"user" 用户在界面停止 / "agent" 模型调用 terminal_bg_kill /
        # "system" 会话删除或应用退出）；None = 自然退出。完成回报据此决定怎么通知。
        self.stopped_by: str | None = None
        # 模型是否已经从工具结果里看到了它的终态（terminal_bg_status 返回 running=false、
        # terminal_bg_kill 返回）。已看到的就不必再把「命令完成」回报给会话——否则同一份结果出现两遍，
        # 空闲时还会白白叫醒一轮。
        self.observed = False
        # 「启动」事件的广播任务：退出事件必须排在它之后（极快退出的进程否则会让 exited 抢在 started 前面，
        # 卡片里留下一行永远不消失的假「运行中」）
        self.start_task: asyncio.Task | None = None
        # deque 按字符块环形截断：total_chars 记录累计产出量（offset 基准）
        self.buffer: deque[str] = deque()
        self.total_chars = 0
        self._buffered_chars = 0
        self.returncode: int | None = None
        self.finished_at: float | None = None
        # plan-474-2105：完成回报——进程退出后回调一次（由 bg_notify 投递到会话）
        self.turn_id = turn_id
        self.on_exit = on_exit
        self.notified = False
        # plan-20261120-non-tool-capture：后台命令启动前的轻量工作区快照基线，退出时补记文件变更
        self.write_baseline: dict[str, Any] | None = None

    def append_output(self, text: str) -> None:
        if not text:
            return
        # 绝对游标只能向前。丢弃旧内容时只减窗口内的计数。
        self.total_chars += len(text)
        if len(text) >= _MAX_BUFFER_CHARS:
            self.buffer.clear()
            self._buffered_chars = 0
            text = text[-_MAX_BUFFER_CHARS:]
        # 控制单块上限，避免超长首段每收到一个新字符就复制整个窗口。
        for i in range(0, len(text), _BLOCK_CHARS):
            self.buffer.append(text[i:i + _BLOCK_CHARS])
        self._buffered_chars += len(text)
        while self._buffered_chars > _MAX_BUFFER_CHARS:
            first = self.buffer.popleft()
            drop = min(len(first), self._buffered_chars - _MAX_BUFFER_CHARS)
            if drop < len(first):
                self.buffer.appendleft(first[drop:])
            self._buffered_chars -= drop

    def read_from(self, offset: int) -> tuple[str, int]:
        """按绝对游标取仍在窗口的增量；追平后轮询不再扫描所有片段。"""
        end = self.total_chars
        if offset >= end or not self._buffered_chars:
            return "", end
        need = end - max(0, offset)
        if need >= self._buffered_chars:
            return "".join(self.buffer), end
        chunks = []
        for chunk in reversed(self.buffer):
            if len(chunk) >= need:
                chunks.append(chunk[-need:])
                break
            chunks.append(chunk)
            need -= len(chunk)
        return "".join(reversed(chunks)), end


class SessionEntries(MutableMapping[str, _BgEntry]):
    """全局 ID 查找与会话分组共用条目，增删和批量恢复都经同一更新路径。"""

    def __init__(self) -> None:
        self._all: dict[str, _BgEntry] = {}
        self._groups: dict[int, dict[str, _BgEntry]] = {}

    def __getitem__(self, key: str) -> _BgEntry:
        return self._all[key]

    def __iter__(self) -> Iterator[str]:
        return iter(self._all)

    def __len__(self) -> int:
        return len(self._all)

    def values(self) -> ValuesView[_BgEntry]:
        return self._all.values()

    def for_session(self, session_id: int) -> ValuesView[_BgEntry]:
        return self._groups.get(session_id, {}).values()

    def __setitem__(self, key: str, value: _BgEntry) -> None:
        previous = self._all.get(key)
        self._all[key] = value
        sid = value.session_id
        if previous is not None and previous.session_id != sid:
            self._remove_from_group(previous.session_id, key)
            # 极少发生的键碰撞：保持旧字典按首次插入排序的同时间戳行为。
            self._groups[sid] = {k: e for k, e in self._all.items() if e.session_id == sid}
        else:
            self._groups.setdefault(sid, {})[key] = value

    def _remove_from_group(self, session_id: int, key: str) -> None:
        group = self._groups[session_id]
        del group[key]
        if not group:
            del self._groups[session_id]

    def __delitem__(self, key: str) -> None:
        entry = self._all.pop(key)
        self._remove_from_group(entry.session_id, key)

    def clear(self) -> None:
        self._all.clear()
        self._groups.clear()
