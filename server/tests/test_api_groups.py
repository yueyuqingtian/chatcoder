"""Route preselection must only skip proven static misses, never alter FastAPI result."""

import asyncio
from contextlib import asynccontextmanager

import httpx
import pytest
from fastapi import APIRouter, Depends, FastAPI
from starlette.routing import Match

from app.gateway.api_groups import LiteralPrefixRouter, include_api


def build(indexed):
    calls = []

    @asynccontextmanager
    async def lifespan(_app):
        calls.append("opened")
        yield
        calls.append("closed")

    def auth_marker():
        calls.append("guarded")
        return "fixture"

    app = FastAPI()
    names = APIRouter(lifespan=lifespan)

    @names.get("/history/{number}")
    async def history(number: int, ok: str = Depends(auth_marker)):
        return {"id": number, "marker": ok}

    @names.get("/archive")
    async def archive():
        return {"empty": True}

    writes = APIRouter()

    @writes.post("/history/{number}")
    async def send(number: int):
        return {"created": number}

    fallback = APIRouter()

    @fallback.get("/{root}/status")
    async def catch(root: str):
        return {"root": root}

    for item in (names, writes, fallback):
        if indexed:
            include_api(app, item, tags=["fixture"])
        else:
            app.include_router(item, prefix="/api", tags=["fixture"])
    return app, names, calls


async def compare(cases, root=""):
    expected, first, a_calls = build(False)
    actual, second, b_calls = build(True)
    assert expected.openapi() == actual.openapi()
    async with expected.router.lifespan_context(expected), actual.router.lifespan_context(actual):
        for router in first, second:

            @router.get("/late")
            async def later():
                return {"live": True}

        async def receive(app):
            transport = httpx.ASGITransport(app=app, root_path=root)
            async with httpx.AsyncClient(transport=transport, base_url="http://fixture") as client:
                seen = []
                for method, path in cases:
                    reply = await client.request(method, root + path)
                    seen.append(
                        (
                            reply.status_code,
                            reply.headers.get("allow"),
                            reply.headers.get("location"),
                            reply.content,
                        )
                    )
                return seen

        a, b = await asyncio.gather(receive(expected), receive(actual))
        assert a == b
        assert a_calls == b_calls
        assert expected.url_path_for("history", number="4") == actual.url_path_for(
            "history", number="4"
        )
    assert a_calls == b_calls and a_calls[0] == "opened" and a_calls[-1] == "closed"
    assert "guarded" in b_calls


@pytest.mark.asyncio
@pytest.mark.parametrize("root", ["", "/mounted"])
async def test_responses_lifespan_and_validation(root):
    paths = [
        "/api/history/1",
        "/api/history/abc",
        "/api/history/1/",
        "/api/archive",
        "/api/other/status",
        "/api/history/status",
        "/api/late",
        "/api/absent",
        "/api//history/1",
        "/api/archive/",
        "/api/history/1?a=2",
    ]
    await compare([(op, path) for path in paths for op in ("GET", "POST", "PATCH", "HEAD")], root)


def test_exact_first_segment_only_and_nonnative_routes_fall_back():
    app, _, _ = build(True)
    if not hasattr(APIRouter, "matches"):
        pytest.skip("Older FastAPI exposes flat routes")
    groups = [r for r in app.routes if hasattr(r, "original_router")]
    assert len(groups) == 3
    hit = {"type": "http", "path": "/api/archive", "method": "GET", "root_path": ""}
    assert groups[0].matches(dict(hit))[0] is Match.FULL
    assert groups[0].matches(dict(hit, path="/api/archived"))[0] is Match.NONE
    assert groups[0].matches(dict(hit, method="PUT"))[0] is Match.PARTIAL
    assert groups[-1].matches(dict(hit, path="/api/custom/status"))[0] is Match.FULL


def test_late_websocket_registration_matches_baseline():
    if not hasattr(APIRouter, "matches"):
        pytest.skip("Older FastAPI exposes flat routes")
    scope = {
        "type": "websocket",
        "path": "/api/live",
        "root_path": "",
        "headers": [],
        "scheme": "ws",
    }
    outcomes = []
    for indexed in (False, True):
        app, router, _ = build(indexed)
        first = next(group for group in app.routes if hasattr(group, "original_router"))
        before = first.matches(dict(scope))[0]

        @router.websocket("/live")
        async def live(socket):
            await socket.close()

        outcomes.append((before, first.matches(dict(scope))[0]))
    assert outcomes[0] == outcomes[1]
    assert outcomes[0] == (Match.NONE, Match.FULL)


@pytest.mark.asyncio
@pytest.mark.parametrize("mount", ["", "/root"])
async def test_literal_prefix_preserves_mount_partial_and_late_routes(mount):
    async def query(cls):
        app = FastAPI()
        router = cls(prefix="/projects")

        @router.get("/{name}")
        async def details(name: str):
            return {"name": name}

        app.include_router(router, prefix="/v2/prefix")
        transport = httpx.ASGITransport(app=app, root_path=mount)
        async with httpx.AsyncClient(transport=transport, base_url="http://fixture") as client:
            results = []
            for method in ("GET", "POST"):
                for tail in (
                    "/projects/ok",
                    "/projects/ok/",
                    "/other",
                    "/xprojects/ok",
                    "/projects2/t",
                ):
                    response = await client.request(method, mount + "/v2/prefix" + tail)
                    results.append(
                        (
                            response.status_code,
                            response.headers.get("allow"),
                            response.headers.get("location"),
                            response.content,
                        )
                    )
        if hasattr(APIRouter, "matches"):
            first = next(group for group in app.routes if hasattr(group, "original_router"))
            ws = {
                "type": "websocket",
                "path": "/v2/prefix/projects/live",
                "root_path": "",
                "headers": [],
                "scheme": "ws",
            }
            results.append(first.matches(dict(ws))[0])

            @router.websocket("/live")
            async def live(socket):
                await socket.close()

            results.append(first.matches(dict(ws))[0])
            assert results[-2:] == [Match.NONE, Match.FULL]
        return app.openapi(), results

    baseline = await query(APIRouter)
    assert baseline[1][0][0] == 200
    assert baseline[1][5][0] == 405
    assert await query(LiteralPrefixRouter) == baseline


def test_new_wrapper_routes_disable_fast_skip():
    if not hasattr(APIRouter, "matches"):
        pytest.skip("Older FastAPI exposes flat routes")
    app, _, _ = build(True)
    mount = next(group for group in app.routes if hasattr(group, "original_router"))
    scope = {"type": "http", "path": "/api/extra", "method": "GET", "root_path": ""}
    assert mount.matches(dict(scope))[0] is Match.NONE

    @mount.original_router.get("/extra")
    async def extra():
        return {}

    assert mount.matches(dict(scope))[0] is Match.FULL
