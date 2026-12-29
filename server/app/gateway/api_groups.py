"""Skip only HTTP groups whose first literal path segment cannot match.

Keep FastAPI in charge of ordering, redirects, method checks, dependencies and dispatch.
The fallback is always the standard router; nothing about a specific request is cached.
"""

from __future__ import annotations

from fastapi import APIRouter, FastAPI
from fastapi.routing import APIRoute
from starlette.routing import Match


class LiteralPrefixRouter(APIRouter):
    """Literal-only hot routers avoid an extra include layer on successful hits."""

    def matches(self, scope):
        prefix = self.prefix
        if (
            prefix
            and "{" not in prefix
            and "}" not in prefix
            and (
                scope["type"] == "websocket"
                or (scope["type"] == "http" and prefix not in scope.get("path", ""))
            )
            and all(
                type(route) is APIRoute and route.path.startswith(prefix) for route in self.routes
            )
        ):
            # A mount may use any parent prefix. Absence of the literal anywhere
            # suffices; a substring, a late WS/custom route or any doubt delegates.
            return Match.NONE, {}
        return super().matches(scope)


class _ApiGroup(APIRouter):
    def __init__(self, child: APIRouter, stems: set[str]):
        super().__init__()
        self.include_router(child)
        self._mount = self.routes[0]
        self._child = child
        self._branches = tuple((route, route.path) for route in child.routes)
        self._stems = frozenset(stems)

    def _unchanged(self):
        # Route sets normally stay fixed. A late include, replacement or path change
        # disables the fast miss and hands matching back to FastAPI.
        if len(self.routes) != 1 or self.routes[0] is not self._mount:
            return False
        routes = self._child.routes
        return len(routes) == len(self._branches) and all(
            item is original and item.path == path
            for item, (original, path) in zip(routes, self._branches, strict=True)
        )

    def matches(self, scope):
        # Only HTTP APIRoutes were admitted. A later WebSocket registration also
        # changes the branch list, so it never gets skipped here.
        if scope["type"] == "websocket" and self._unchanged():
            return Match.NONE, {}
        if scope["type"] == "http" and not scope.get("root_path"):
            path = scope.get("path", "")
            if path.startswith("/api/"):
                stem = path[5:].partition("/")[0]
                if stem not in self._stems and self._unchanged():
                    return Match.NONE, {}
        return super().matches(scope)


def include_api(app: FastAPI, router: APIRouter, *, tags: list[str]) -> None:
    """Standard include for dynamic-first, nested, custom and legacy flat routers."""
    stems = set()
    if hasattr(APIRouter, "matches") and type(router) is APIRouter:
        for route in router.routes:
            if type(route) is not APIRoute or not route.path.startswith("/"):
                break
            stem = route.path[1:].partition("/")[0]
            if not stem or "{" in stem or "}" in stem:
                break
            stems.add(stem)
        else:
            if stems:
                app.include_router(_ApiGroup(router, stems), prefix="/api", tags=tags)
                return
    app.include_router(router, prefix="/api", tags=tags)
