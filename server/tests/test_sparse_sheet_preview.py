"""跨块稀疏区域、默认密集兼容和只读缓存。所有资源仅在临时目录。"""
import asyncio
import os
from pathlib import Path

import openpyxl
import pytest
from fastapi import FastAPI
from httpx import ASGITransport, AsyncClient
from openpyxl.styles import Color, Font, PatternFill

from app.gateway.routers import preview
from app.services import spreadsheet_preview as workbook


@pytest.fixture
def book(tmp_path):
    path = tmp_path / "sheet.xlsx"
    wb = openpyxl.Workbook()
    ws = wb.active
    ws.title = "数据"
    ws["A1"] = 0
    ws["B2"] = False
    ws["C3"] = "=1+2"
    ws["D4"].fill = PatternFill("solid", fgColor="FFAABBCC")
    ws["E5"].font = Font(color=Color(indexed=10), bold=True)
    ws["B199"] = "跨块"
    ws.merge_cells("B199:C203")
    ws.merge_cells("F199:G204")
    ws.column_dimensions["A"].width = 28
    ws.row_dimensions[26].height = 45
    ws.cell(120_000, 2048, "最远")
    wb.save(path)
    return path


def test_sparse_retains_real_values_formulas_and_blank_styles(book):
    _, sheets, _ = workbook.book_for(book)
    ws = sheets["数据"][0]
    old_keys = set(ws._cells)
    small = workbook.region(book, "数据", 0, 0, sparse=True)
    dense = workbook.region(book, "数据", 0, 0)
    assert len(dense["cells"]) == 10000
    assert [(cell["row"], cell["col"]) for cell in small["cells"]] == [
        (0, 0), (1, 1), (2, 2), (3, 3), (4, 4), (198, 1), (198, 5),
    ]
    for c in small["cells"]:
        assert c == dense["cells"][c["row"] * 50 + c["col"]]
    assert small["cells"][0]["text"] == "0"
    assert small["cells"][1]["text"] == "FALSE"
    assert small["cells"][2]["text"] == "=1+2（无缓存结果）"
    assert small["cells"][3]["style"]["backgroundColor"] == "#AABBCC"
    assert small["cells"][4]["style"]["color"] == "#FF0000"
    assert small["widths"][0] == 196 and small["heights"][25] == 60
    assert all(small[k] == dense[k] for k in ("merges", "widths", "heights"))
    other = workbook.region(book, "数据", 200, 2, sparse=True)
    assert other["cells"] == small["cells"][-2:]
    assert other["merges"] == small["merges"]
    far = workbook.region(book, "数据", 119_800, 2000, sparse=True)
    assert far["cells"][0]["text"] == "最远"
    assert not workbook.region(book, "数据", 400, 100, sparse=True)["cells"]
    assert set(ws._cells) == old_keys


@pytest.mark.parametrize("ext,sep", [("csv", ","), ("tsv", "\t")])
def test_sparse_csv_changes_without_timestamp_update(tmp_path, ext, sep):
    path = tmp_path / ("表." + ext)
    path.write_bytes(sep.join(["", "0", " ", "", "甲"]).encode())
    stamp = path.stat()
    dense = workbook.region(path, "表", 0, 0)
    assert len(dense["cells"]) == 5
    path.write_bytes(sep.join(["", "0", " ", "", "乙"]).encode())
    os.utime(path, ns=(stamp.st_atime_ns, stamp.st_mtime_ns))
    assert path.stat().st_size == stamp.st_size and path.stat().st_mtime_ns == stamp.st_mtime_ns
    sparse = workbook.region(path, "表", 0, 0, sparse=True)
    assert [(c["col"], c["text"]) for c in sparse["cells"]] == [(1, "0"), (2, " "), (4, "乙")]


def test_biff_default_layout_keeps_anchors():
    path = Path(__file__).parent / "fixtures/preview-styles.xls"
    dense = workbook.region(path, "样式", 1, 1)
    sparse = workbook.region(path, "样式", 1, 1, sparse=True)
    assert sparse["cells"][0] == dense["cells"][0]
    assert sparse["cells"][0]["style"]["fontWeight"] == "bold"
    assert all(sparse[k] == dense[k] for k in ("merges", "widths", "heights"))
    assert all(c in sparse["cells"] for c in dense["cells"] if c["text"])


@pytest.mark.asyncio
async def test_shared_book_concurrent_windows_release_auth_session(book, monkeypatch):
    from app.persistence import database as db
    from app.persistence.models.collaboration import Room
    from app.persistence.models.project import Project
    from sqlalchemy import event
    from contextvars import ContextVar

    def seed(conn):
        project = Project(name="合成工作簿", path=str(book.parent))
        conn.add(project)
        conn.flush()
        room = Room(project_id=project.id, title="A", members=[], contexts={}, updated=1)
        conn.add(room)
        conn.flush()
        ids = dict(source="collaboration", project_id=project.id, room_id=room.id,
                   path=book.name, sheet="数据")
        conn.commit()
        return ids

    params = await db.run_write_locked(seed)
    checked = ContextVar("checked")
    engines = {db.engine.sync_engine, db.io_engine.sync_engine}
    app = FastAPI()
    app.include_router(preview.router, prefix="/api")
    original = workbook.region

    def checkout(_, entry, proxy):
        checked.get().add(entry)

    def checkin(_, entry):
        checked.get().discard(entry)

    def validate(*args, **kwargs):
        assert not checked.get()
        return original(*args, **kwargs)

    monkeypatch.setattr(workbook, "region", validate)
    for engine in engines:
        event.listen(engine, "checkout", checkout)
        event.listen(engine, "checkin", checkin)
    try:
        async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test",
                               trust_env=False) as ac:
            async def fetch(**data):
                checked.set(set())
                return await ac.get("/api/preview/region", params={**params, **data})
            one, two, three, four = await asyncio.gather(
                fetch(), fetch(sparse=False), fetch(sparse=True), fetch(sparse=True, row=200)
            )
            assert one.content == two.content
            assert "no-cache" in three.headers["cache-control"]
            assert len(three.json()["cells"]) == 7 and len(four.json()["cells"]) == 2
            assert len(three.content) < len(one.content) // 50
            for change, status in [({"room_id": -1}, 404), ({"project_id": -1}, 403),
                                   ({"path": "../outside.xlsx"}, 403), ({"sparse": "bad"}, 422),
                                   ({"cols": 51}, 422), ({"rows": 201}, 422)]:
                assert (await fetch(**change)).status_code == status
    finally:
        for engine in engines:
            event.remove(engine, "checkout", checkout)
            event.remove(engine, "checkin", checkin)

