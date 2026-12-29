"""只读工作台快照，按实际工作目录、查询参数与写入世代隔离。"""
import asyncio
import contextvars
from collections import OrderedDict
from time import monotonic
from typing import Awaitable, Callable, TypeVar

T = TypeVar("T")
snapshots = contextvars.ContextVar("workbench_snapshots", default=False)
_generation = 0
_cache: OrderedDict[tuple, tuple[float, object]] = OrderedDict()
_running: dict[tuple, asyncio.Task] = {}


def invalidate() -> None:
    global _generation
    _generation += 1
    _cache.clear()


async def read(fn: Callable[..., Awaitable[T]], *args) -> T:
    """调用前已解析工作区。只缓存明确列出的轻量视图，不缓存正文和变更内容。"""
    if not snapshots.get():
        return await fn(*args)
    generation = _generation
    key = (generation, fn, *args)
    cached = _cache.get(key)
    if cached and cached[0] > monotonic():
        _cache.move_to_end(key)
        return cached[1]
    running = (asyncio.get_running_loop(), key)
    task = _running.get(running)
    if task is not None:
        return await asyncio.shield(task)
    if len(_running) >= 32:
        return await fn(*args)

    async def request():
        try:
            data = await fn(*args)
            if generation == _generation:
                _cache[key] = monotonic() + .65, data
                while len(_cache) > 32:
                    _cache.popitem(last=False)
            return data
        finally:
            _running.pop(running, None)

    task = _running[running] = asyncio.create_task(request())
    # 首个视图取消后，下一位订阅者仍能拿到同一次查询。无人订阅时回收异常。
    task.add_done_callback(lambda done: None if done.cancelled() else done.exception())
    return await asyncio.shield(task)
