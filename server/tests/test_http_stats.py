"""ASGI 计时不更改响应体和快照协议。仅在测试进程写内存计数。"""
import json
from types import SimpleNamespace

import httpx
import pytest
from fastapi import APIRouter, FastAPI

from app.core import http_stats as metrics


@pytest.fixture(autouse=True)
def fresh(monkeypatch):
    monkeypatch.setattr(metrics, "_series", {})


async def sample(monkeypatch, *, status=200, elapsed=3, method="GET", snapshot=b"", name="history"):
    scope = {"type": "http", "method": method,
             "headers": [(b"x-chatcoder-snapshot", snapshot)],
             "path": "/private/abc", "query_string": b"q=private",
             "route": SimpleNamespace(path="/api/" + name + "/{id}")}
    times = iter([0.0, elapsed / 1000, (elapsed + 30) / 1000])
    monkeypatch.setattr(metrics, "perf_counter", lambda: next(times))
    old = metrics.snapshots.get()
    sent = []

    async def send(event):
        sent.append(event)

    async def app(scope, receive, emit):
        assert metrics.snapshots.get() is (method == "GET" and snapshot == b"1")
        headers = [(b"etag", b"test"), (b"X-Process-Time-Ms", b"old")]
        await emit({"type": "http.response.start", "status": status, "headers": headers})
        assert headers[-1] == (b"X-Process-Time-Ms", b"old")
        await emit({"type": "http.response.body", "body": b"abc", "more_body": True})
        assert len(sent) == 2 and sent[1]["body"] == b"abc"
        await emit({"type": "http.response.body", "body": b"defg"})

    await metrics.HttpStats(app)(scope, None, send)
    assert sent[0]["headers"] == [(b"etag", b"test"), (b"x-process-time-ms", f"{elapsed:.3f}".encode())]
    assert sent[2]["body"] == b"defg"
    assert metrics.snapshots.get() is old


@pytest.mark.asyncio
async def test_windows_and_success_only_ranking(monkeypatch):
    calls = []
    monkeypatch.setattr(metrics, "invalidate", lambda: calls.append(True))
    await sample(monkeypatch, status=404, elapsed=1000)
    await sample(monkeypatch, snapshot=b"1", elapsed=5)
    await sample(monkeypatch, status=501, elapsed=400)
    await sample(monkeypatch, snapshot=b"refresh", elapsed=320)
    assert len(calls) == 2
    for i in range(1, 20):
        await sample(monkeypatch, elapsed=i)
    assert metrics.report()["warm_order"] == []
    await sample(monkeypatch, elapsed=20)
    view = metrics.report()
    assert view["warm_order"] == ["GET /api/history/{id}"]
    row = view["http"][0]
    assert "private" not in json.dumps(view)
    assert (row["window_count"], row["warm_count"], row["first_ok_ms"]) == (24, 20, 320)
    assert (row["p95_ms"], row["warm_p95_ms"], row["warm_p99_ms"]) == (430, 19, 20)
    assert (row["direct_ok"], row["bytes"], row["bytes_known"]) == (21, 7, True)
    assert (row["errors"], row["client_errors"], row["slow_count"]) == (1, 1, 3)
    assert (row["snapshot_requests"], row["refresh_requests"]) == (1, 1)
    for i in range(1, 221):
        await sample(monkeypatch, elapsed=i, method="POST", name="write")
    order = metrics.report()["warm_order"]
    assert order == ["POST /api/write/{id}", "GET /api/history/{id}"]
    row = next(r for r in metrics.snapshot() if r["route"] == order[0])
    assert (row["warm_count"], row["window_count"], row["count"]) == (200, 200, 220)
    assert (row["p50_ms"], row["warm_p50_ms"], row["warm_p95_ms"]) == (150, 120, 210)
    assert row["slow_count"] == 0 and len(calls) == 442


@pytest.mark.asyncio
async def test_incomplete_stream_and_file_send():
    scope = {"type": "http", "method": "GET", "route": SimpleNamespace(path="/files/{id}")}

    async def send(event):
        pass

    async def file(scope, receive, emit):
        await emit({"type": "http.response.start", "status": 200})
        await emit({"type": "http.response.pathsend", "path": "private"})

    async def broken(scope, receive, emit):
        await emit({"type": "http.response.start", "status": 200})
        await emit({"type": "http.response.body", "body": b"a", "more_body": True})
        raise ConnectionError("synthetic")

    with pytest.raises(ConnectionError):
        await metrics.HttpStats(broken)(scope, None, send)
    await metrics.HttpStats(file)(scope, None, send)
    row = metrics.snapshot()[0]
    assert (row["direct_ok"], row["incomplete"], row["bytes_known"]) == (1, 1, False)
    assert "private" not in json.dumps(row)


@pytest.mark.asyncio
async def test_nested_template_and_unknown_path():
    app = FastAPI()
    nested = APIRouter(prefix="/messages")

    @nested.get("/{mid}")
    async def view(mid: str):
        return {"ok": True}

    app.add_middleware(metrics.HttpStats)
    app.include_router(nested, prefix="/api")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app), base_url="http://fixture") as client:
        response = await client.get("/api/messages/private?note=private")
        assert response.json() == {"ok": True}
        assert float(response.headers["X-Process-Time-Ms"]) >= 0
        assert (await client.get("/missing/private")).status_code == 404
    assert [v["route"] for v in metrics.snapshot()] == ["GET /api/messages/{mid}"]
    assert "private" not in json.dumps(metrics.report())
