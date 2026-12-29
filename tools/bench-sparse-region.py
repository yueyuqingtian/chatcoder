"""用合成工作簿实测旧密集/新密集/新稀疏。Python 走 ASGI 路由；Rust 可选本地空库。"""
import argparse
import asyncio
import hashlib
import json
import math
import os
from pathlib import Path
import runpy
import shutil
from statistics import median
import subprocess
import sys
import tempfile
from time import perf_counter_ns

import httpx

TOOLS = Path(__file__).resolve().parent
COMMON = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
FID = "1234567890abcdef"
WINDOW = {"source": "upload", "file_id": FID, "filename": "window.xlsx", "sheet": "同步表"}


def seed(root):
    import openpyxl
    from openpyxl.styles import PatternFill

    upload = root / "uploads" / FID
    upload.mkdir(parents=True)
    wb = openpyxl.Workbook()
    sheet = wb.active
    sheet.title = WINDOW["sheet"]
    for i in range(1, 401):
        sheet.cell(i, 1, f"第{i}行")
        if i % 4 == 1:
            sheet.cell(i, 7, i)
    sheet["B199"] = "合并区 199"
    sheet.merge_cells("B199:C202")
    sheet.merge_cells("H199:I203")
    sheet["B3"].fill = PatternFill("solid", fgColor="FF64AAD2")
    sheet["C4"] = 0
    sheet["D4"] = False
    sheet["E4"] = "=1+2"
    sheet.column_dimensions["A"].width = 24
    sheet.row_dimensions[26].height = 36
    sheet.cell(120_000, 2048, "最远点")
    wb.save(upload / WINDOW["filename"])
    shutil.copyfile(TOOLS.parent / "server/tests/fixtures/preview-styles.xls", upload / "legacy.xls")
    (upload / "text.csv").write_bytes(b",0,,example\n,,,\n")
    (upload / "text.tsv").write_bytes(b"\t0\t\texample\n\t\t\t\n")


def digest(body):
    return hashlib.sha256(json.dumps(body, sort_keys=True).encode()).hexdigest()


async def measure(client, version, rounds):
    url = "/api/preview/region"
    params = dict(WINDOW)
    sparse = version in ("S", "RS")
    if sparse:
        params["sparse"] = "true"

    async def get():
        started = perf_counter_ns()
        response = await client.get(url, params=params)
        time = (perf_counter_ns() - started) / 1e6
        response.raise_for_status()
        if not version.startswith("R"):
            assert "no-cache" in response.headers["cache-control"]
        return round(time, 4), response.content

    first, receipt = await get()
    block = json.loads(receipt)
    cells = {(c["row"], c["col"]): c for c in block["cells"]}
    assert len(cells) == len(block["cells"]) == (256 if sparse else 10_000)
    assert cells[2, 1]["style"]["backgroundColor"] == "#64AAD2"
    assert cells[3, 2]["text"] == "0" and cells[3, 3]["text"] == "FALSE"
    assert "无缓存结果" in cells[3, 4]["text"]
    assert cells[198, 1]["text"] == "合并区 199" and cells[198, 7]["text"] == ""
    assert block["widths"]["0"] == 168 and block["heights"]["25"] == 48
    samples, parallel = [], []
    for _ in range(rounds):
        elapsed, blob = await get()
        assert blob == receipt
        samples.append(elapsed)
    for _ in range(math.ceil(rounds / 4)):
        for elapsed, blob in await asyncio.gather(*[get() for _ in range(4)]):
            assert blob == receipt
            parallel.append(elapsed)

    def summary(sequence):
        return {"p50": round(median(sequence), 3),
                "p95": sorted(sequence)[math.ceil(.95 * len(sequence)) - 1],
                "samples": sequence}

    next_block = (await client.get(url, params={**params, "row": 200})).raise_for_status().json()
    for tile in [block, next_block]:
        assert [198, 1, 202, 3] in tile["merges"] and [198, 7, 203, 9] in tile["merges"]
        assert any(c["row"] == 198 and c["text"] == "合并区 199" for c in tile["cells"])
        assert any(c["row"] == 198 and c["col"] == 7 for c in tile["cells"])
    if sparse:
        legacy = (await client.get(url, params={**params, "filename": "legacy.xls",
                                                "sheet": "样式", "row": 1, "col": 1})).raise_for_status().json()
        assert legacy["cells"][0]["row"] == legacy["cells"][0]["col"] == 0
        assert legacy["cells"][0]["style"]["fontWeight"] == "bold"
        for ext in ("csv", "tsv"):
            res = (await client.get(url, params={**params, "filename": "text." + ext, "sheet": "text"}))
            assert [c["text"] for c in res.raise_for_status().json()["cells"]] == ["0", "example"]
        for bad in ({"rows": 201}, {"cols": 51}, {"sparse": "bad"}):
            assert (await client.get(url, params={**params, **bad})).status_code == 422
    bounds = {k: v for k, v in block.items() if k != "cells"}
    bounds["merges"].sort()
    return {"side": version, "first": first, "serial": summary(samples),
            "parallel4": summary(parallel), "n": 2 + len(samples) + len(parallel),
            "bytes": len(receipt), "cells": len(cells), "geometry": digest(bounds),
            "contract": digest(block["cells"])}


async def replay_fixture(client):
    """给浏览器用例原样重放元信息与两个相交的 200×50 窗口，不输出本机根或工作簿文件。"""
    meta = {k: v for k, v in WINDOW.items() if k != "sheet"}
    workbook = (await client.get("/api/preview/workbook", params=meta)).raise_for_status().json()
    result = {"workbook": workbook}
    for row, count in ((0, 256), (200, 252)):
        params = {**WINDOW, "sparse": "true", "row": row}
        response = (await client.get("/api/preview/region", params=params)).raise_for_status()
        tile = result[str(row)] = response.json()
        assert len(tile["cells"]) == count
        assert any(c["row"] == 198 and c["text"] == "合并区 199" for c in tile["cells"])
    return result


def export_fixture(destination):
    if destination.suffix.lower() != ".json" or destination.exists() or destination.is_symlink():
        raise ValueError("请提供新的 .json 文件路径，已有目标不覆盖")
    with tempfile.TemporaryDirectory(prefix="chatcoder-window-data-") as folder:
        base = Path(folder).resolve()
        seed(base)
        data = run("fixture", 1, base)
    output = json.dumps(data, ensure_ascii=False).encode("utf8")
    with destination.open("xb") as stream:
        stream.write(output)
    print("SHEET_FIXTURE_SHA256=" + hashlib.sha256(output).hexdigest())


async def python_lane(version, rounds):
    root = Path.cwd().parent
    assert root.name.startswith("chatcoder-window-") and Path.cwd().name == "server"
    assert not Path(".env").exists()
    assert Path(os.environ["UPLOADS_DIR"]).resolve() == root / "uploads"
    sys.path.insert(0, str(Path.cwd()))
    from fastapi import FastAPI
    from sqlalchemy import event
    from app.gateway.routers import preview
    from app.persistence import database as db
    from app.services.attachment_service import uploads_root

    assert uploads_root() == root / "uploads"
    calls = []
    for engine in {db.engine.sync_engine, db.io_engine.sync_engine}:
        event.listen(engine, "before_cursor_execute", lambda *args: calls.append(True))
    app = FastAPI()
    app.include_router(preview.router, prefix="/api")
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app),
                                 base_url="http://test", trust_env=False) as client:
        if version == "fixture":
            result = await replay_fixture(client)
        else:
            result = await measure(client, version, rounds)
    assert not calls, "上传副本不应查询数据库"
    if version != "fixture":
        result["sql"] = len(calls)
    print("RESULT=" + json.dumps(result))


def run(version, rounds, workspace):
    with tempfile.TemporaryDirectory(prefix="chatcoder-window-") as tmp:
        root = Path(tmp).resolve()
        shutil.copytree(workspace / "uploads", root / "uploads")
        if version.startswith("R"):
            service = runpy.run_path(str(TOOLS / "bench-rust-generation.py"))["service"]

            async def native():
                with service(root, "http://127.0.0.1:1/v1") as (url, _):
                    async with httpx.AsyncClient(base_url=url, trust_env=False, timeout=20) as client:
                        return await measure(client, version, rounds)
            return asyncio.run(native())

        COMMON["source"](root, False)
        env = COMMON["isolated_env"](root)
        env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1",
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1")
        if version == "A":
            # 仅还原交接点原本未改动的 spreadsheet_preview 与最后的 region 路由。
            for file in ("app/services/spreadsheet_preview.py", "app/gateway/routers/preview.py"):
                path = root / "server" / file
                old = subprocess.check_output(["git", "--no-optional-locks", "show",
                                               COMMON["BASE"] + ":server/" + file],
                                              cwd=TOOLS.parent, env=env, timeout=30)
                if file.endswith("/preview.py"):
                    marker = b'@router.get("/region")'
                    old = path.read_bytes().split(b"def _region_response(", 1)[0] + marker + old.split(marker, 1)[1]
                path.write_bytes(old)
        result = subprocess.run([sys.executable, "-I", "-B", "-X", "utf8", str(Path(__file__).resolve()),
                                 "--lane", version, "--rounds", str(rounds)], env=env,
                                cwd=root / "server", stdin=subprocess.DEVNULL,
                                timeout=480, capture_output=True)
        if result.returncode:
            print(result.stderr.decode("utf8", "replace")[-1600:].replace(str(root), "<synthetic>"))
            raise RuntimeError(version)
        return json.loads(result.stdout.decode("utf8").rsplit("RESULT=", 1)[1])


if __name__ == "__main__":
    parser = argparse.ArgumentParser()
    parser.add_argument("--rounds", type=int, choices=range(1, 101), default=20)
    parser.add_argument("--lane", choices=("A", "B", "S", "fixture"))
    parser.add_argument("--fixture", type=Path, help="只导出合成 ASGI 回执 JSON，供前端离线回放")
    parser.add_argument("--rust", action="store_true")
    parser.add_argument("--quick", action="store_true")
    args = parser.parse_args()
    assert __debug__
    if args.fixture:
        if args.lane or args.rust or args.quick:
            parser.error("--fixture 不与 --lane、--rust 或 --quick 混用")
        export_fixture(args.fixture)
    elif args.lane:
        asyncio.run(python_lane(args.lane, args.rounds))
    else:
        with tempfile.TemporaryDirectory(prefix="chatcoder-window-data-") as folder:
            base = Path(folder).resolve()
            seed(base)
            schedule = list("ABS" if args.quick else "ABSSBA")
            if args.rust:
                schedule.extend(["RB", "RS"] if args.quick else ["RB", "RS", "RS", "RB"])
            trials = []
            for key in schedule:
                data = run(key, args.rounds, base)
                if key in ("A", "B", "S") and trials:
                    assert data["geometry"] == trials[0]["geometry"]
                if key in ("A", "B") and trials:
                    assert data["contract"] == trials[0]["contract"]
                print(key, data["first"], data["serial"]["p95"], data["parallel4"]["p95"],
                      data["bytes"], flush=True)
                trials.append(data)
            print("SHEET_JSON=" + json.dumps(trials))

