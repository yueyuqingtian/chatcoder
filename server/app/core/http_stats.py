"""纯 ASGI 的 HTTP 计量。只保留静态路由、数值计数和两个固定长度耗时窗口。

全量分位保持从请求开始至 ASGI 完成的旧语义；热成功和响应头测到首个响应头，
排除首次常规成功、快照、4xx/5xx 及未完整发送的流，不用客户端吞吐量给处理器排名。
"""
from collections import deque
from dataclasses import dataclass, field, replace
from math import ceil
from threading import Lock
from time import perf_counter

from app.core.workbench_reads import invalidate, snapshots

_CAPACITY = 200
_WARM_MIN = 20
_METHODS = frozenset({"GET", "HEAD", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"})
_TIME_HEADER = b"x-process-time-ms"


def _window() -> deque[float]:
    return deque(maxlen=_CAPACITY)


def _pct(values: list[float], p: int) -> float | None:
    return round(values[ceil(len(values) * p / 100) - 1], 3) if values else None


@dataclass
class Series:
    elapsed: deque[float] = field(default_factory=_window)
    warm: deque[float] = field(default_factory=_window)
    count: int = 0
    errors: int = 0
    rejected: int = 0
    incomplete: int = 0
    slow: int = 0
    opted_in: int = 0
    refresh: int = 0
    direct: int = 0
    last_bytes: int | None = 0
    first_ok: float | None = None

    def record(self, method, status, duration, ready, size, opted_in, refresh, complete):
        self.count += 1
        self.errors += int(status >= 500)
        self.rejected += int(400 <= status < 500)
        self.incomplete += int(not complete)
        self.opted_in += int(opted_in)
        self.refresh += int(refresh)
        self.last_bytes = size
        self.elapsed.append(duration)
        self.slow += int(ready > (150 if method in {"GET", "HEAD"} else 500))
        if complete and 200 <= status < 300 and not opted_in:
            self.direct += 1
            if self.first_ok is None:
                self.first_ok = round(ready, 3)
            else:
                self.warm.append(ready)

    def row(self, route: str) -> dict:
        values = sorted(self.elapsed)
        hot = sorted(self.warm)
        return {
            "route": route, "count": self.count, "errors": self.errors,
            "client_errors": self.rejected, "incomplete": self.incomplete, "slow_count": self.slow,
            "snapshot_requests": self.opted_in, "refresh_requests": self.refresh,
            "bytes": self.last_bytes or 0, "bytes_known": self.last_bytes is not None,
            "window_count": len(values), "avg_ms": round(sum(values) / len(values), 3),
            "p50_ms": _pct(values, 50), "p95_ms": _pct(values, 95),
            "p99_ms": _pct(values, 99), "max_ms": _pct(values, 100),
            "direct_ok": self.direct, "first_ok_ms": self.first_ok,
            "warm_count": len(hot), "warm_rankable": len(hot) >= _WARM_MIN,
            "warm_p50_ms": _pct(hot, 50), "warm_p95_ms": _pct(hot, 95),
            "warm_p99_ms": _pct(hot, 99),
        }


_series: dict[str, Series] = {}
_guard = Lock()


def snapshot() -> list[dict]:
    # 只在锁内复制数值，统计与排序不阻塞新的记录。
    with _guard:
        records = [(key, replace(s, elapsed=s.elapsed.copy(), warm=s.warm.copy()))
                   for key, s in _series.items()]
    rows = [s.row(key) for key, s in records]
    return sorted(rows, key=lambda row: (-row["p95_ms"], row["route"]))


def report() -> dict:
    rows = snapshot()
    hot = [row for row in rows if row["warm_rankable"]]
    hot.sort(key=lambda row: (-row["warm_p95_ms"], row["route"]))
    return {"http": rows, "warm_order": [row["route"] for row in hot],
            "sample_capacity": _CAPACITY, "warm_min": _WARM_MIN}


def _template(scope):
    # 新 FastAPI 的 route.path 是子路由的局部模板。只取规范路由对象，
    # 绝不在找不到时回退到 scope["path"] 或原始请求参数。
    context = scope.get("fastapi", {}).get("effective_route_context")
    route = getattr(context, "path", None) or getattr(scope.get("route"), "path", None)
    return route if isinstance(route, str) and route.startswith("/") else None


class HttpStats:
    """既不读取请求体也不缓冲流式响应，保留工作台的快照失效协议。"""

    def __init__(self, app):
        self.app = app

    async def __call__(self, scope, receive, send):
        if scope["type"] != "http":
            return await self.app(scope, receive, send)
        start = perf_counter()
        method = scope["method"]
        headers = scope.get("headers", ())
        refresh = method == "GET" and (b"x-chatcoder-snapshot", b"refresh") in headers
        mutate = refresh or method not in {"GET", "HEAD", "OPTIONS"}
        opted_in = not mutate and (b"x-chatcoder-snapshot", b"1") in headers
        status, size, ready = 500, 0, None
        finished = False
        returned = False

        async def tapped(event):
            nonlocal status, size, ready, finished
            kind = event["type"]
            if kind == "http.response.start":
                status = event["status"]
                ready = (perf_counter() - start) * 1000
                # 不原地改写复用响应对象或上游返回的头列表。
                actual = [(k, v) for k, v in event.get("headers", ()) if k.lower() != _TIME_HEADER]
                actual.append((_TIME_HEADER, f"{ready:.3f}".encode("ascii")))
                event = {**event, "headers": actual}
            await send(event)
            if kind == "http.response.body":
                if size is not None:
                    size += len(event.get("body", b""))
                finished = not event.get("more_body", False)
            elif kind in {"http.response.pathsend", "http.response.zerocopysend"}:
                size = None
                finished = not event.get("more_body", False)

        if mutate:
            invalidate()
        token = snapshots.set(opted_in)
        try:
            await self.app(scope, receive, tapped)
            returned = True
        finally:
            snapshots.reset(token)
            if mutate:
                invalidate()
            template = _template(scope)
            if template and method in _METHODS:
                key = method + " " + template
                elapsed = (perf_counter() - start) * 1000
                with _guard:
                    series = _series.get(key)
                    if series is None and len(_series) < 1024:
                        series = _series[key] = Series()
                    if series is not None:
                        series.record(method, status, elapsed, elapsed if ready is None else ready,
                                      size, opted_in, refresh, returned and finished and ready is not None)
