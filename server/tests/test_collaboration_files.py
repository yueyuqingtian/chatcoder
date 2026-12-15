"""plan-20261213-files-unified：协作项目预览、版本边界及本地演示文稿。"""

from io import BytesIO
from subprocess import run
from zipfile import ZIP_DEFLATED, ZipFile

import pytest
from fastapi import FastAPI, HTTPException
from httpx import ASGITransport, AsyncClient
from PIL import Image

from app.gateway.routers import preview
from app.persistence.database import run_write_locked
from app.persistence.models.collaboration import Room
from app.persistence.models.project import Project
from app.services.presentation_preview import presentation


@pytest.fixture
async def files(tmp_path):
    root = tmp_path / "协作项目"
    root.mkdir()
    (root / "README.md").write_text("# 关于", encoding="utf-8")
    (root / "示例.bin").write_bytes(b"\x00\x00")

    def seed(db):
        project = Project(name="A", path=str(root))
        db.add(project)
        db.flush()
        room = Room(project_id=project.id, title="AA", members=[], contexts={}, updated=1)
        db.add(room)
        db.flush()
        keys = {"room_id": room.id, "project_id": project.id}
        db.commit()
        return keys

    keys = await run_write_locked(seed)
    app = FastAPI()
    app.include_router(preview.router, prefix="/api")
    async with AsyncClient(transport=ASGITransport(app=app), base_url="http://test") as client:
        yield client, root, keys


@pytest.mark.asyncio
async def test_project_scope(files):
    client, root, keys = files
    params = {"source": "collaboration", **keys}

    async def get(endpoint="resource", **extra):
        return await client.get("/api/preview/" + endpoint, params={**params, **extra})

    assert (await get("children")).json()["children"][0]["name"] == "README.md"
    assert (await get(path=str(root / "README.md"))).json()["content"] == "# 关于"
    assert (await get("location", path="示例.bin")).json()["path"] == (root / "示例.bin").as_posix()
    assert (await get(path="示例.bin")).status_code == 415
    assert (await get(path="示例.bin", relative="README.md")).status_code == 200
    assert (await get(path="README.md", relative="../secret")).status_code == 403
    assert (await get(path="README.md", project_id=-1)).status_code == 403
    assert (await get(path="README.md", room_id=-1)).status_code == 404
    assert (await get(path="README.md", session_id=keys["room_id"])).status_code == 400
    assert (await get("location", path="../secret")).status_code == 403
    assert (await get("slides", path="../secret.pptx")).status_code == 403
    assert (await get("comparison", path="../secret")).status_code == 403
    assert (await get("comparison", path=".git/config")).status_code == 403
    assert (await get("comparison", path="README.md", project_id=-1)).status_code == 403


@pytest.mark.asyncio
async def test_changes_and_staged(files):
    client, root, keys = files
    src = root / "测试 中文.ts"
    src.write_text("const value = 1;", encoding="utf-8")
    run(["git", "init", "-q"], cwd=root, check=True)
    run(["git", "add", "--", src.name], cwd=root, check=True)
    src.write_text("const value = 2;", encoding="utf-8")

    async def compare(path=src.name, staged=False):
        response = await client.get(
            "/api/preview/comparison", params={**keys, "path": path, "staged": staged}
        )
        assert response.status_code == 200, response.text
        return response.json()

    assert (await compare())["before"] == "const value = 1;"
    assert (await compare())["after"] == "const value = 2;"
    index = await compare(staged=True)
    assert index["before"] is None and index["after"] == "const value = 1;"
    added = await compare("README.md")
    assert added["before"] is None and added["after"] == "# 关于"
    src.unlink()
    assert (await compare())["deleted"] is True


def make_deck(path, content=""):
    with ZipFile(path, "w", compression=ZIP_DEFLATED) as z:
        z.writestr(
            "ppt/presentation.xml",
            """<p:presentation xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
          <p:sldIdLst><p:sldId r:id="two"/><p:sldId r:id="one"/></p:sldIdLst></p:presentation>""",
        )
        z.writestr(
            "ppt/_rels/presentation.xml.rels",
            """<Relationships>
          <Relationship Id="one" Target="slides/slide1.xml"/>
          <Relationship Id="two" Target="slides/slide2.xml"/></Relationships>""",
        )
        for num in [1, 2]:
            z.writestr(
                f"ppt/slides/slide{num}.xml",
                content
                or f"""<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main"
                xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main"
                xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
              <p:cSld><p:spTree><p:sp><p:txBody>
                  <a:p><a:r><a:t>内容 {num}</a:t></a:r></a:p></p:txBody></p:sp>
              <p:pic><p:blipFill><a:blip r:embed="photo"/></p:blipFill></p:pic>
              </p:spTree></p:cSld></p:sld>""",
            )
        z.writestr(
            "ppt/slides/_rels/slide1.xml.rels",
            """<Relationships>
          <Relationship Id="photo" Target="https://example.invalid/a.png" TargetMode="External"/>
        </Relationships>""",
        )
        z.writestr(
            "ppt/slides/_rels/slide2.xml.rels",
            """<Relationships>
          <Relationship Id="photo" Target="../media/embedded.png"/>
        </Relationships>""",
        )
        photo = BytesIO()
        Image.new("RGB", (2, 2)).save(photo, format="PNG")
        z.writestr("ppt/media/embedded.png", photo.getvalue())


@pytest.mark.asyncio
async def test_slides_order_and_local_images(files):
    client, root, keys = files
    params = {"source": "collaboration", "path": "演示.pptx", **keys}
    make_deck(root / params["path"])
    assert (await client.get("/api/preview/resource", params=params)).json()[
        "kind"
    ] == "presentation"
    result = (await client.get("/api/preview/slides", params=params)).json()
    first, second = result["slides"]
    assert first["items"][0]["text"] == "内容 2"
    assert result["media"][first["items"][1]["image"]].startswith("data:image/png;base64,")
    assert second["items"][0]["text"] == "内容 1"
    assert len(second["items"]) == 1
    assert "https://" not in str(result)
    (root / "旧.ppt").write_bytes(b"old")
    params["path"] = "旧.ppt"
    assert (await client.get("/api/preview/resource", params=params)).json()[
        "kind"
    ] == "unsupported"
    assert (await client.get("/api/preview/slides", params=params)).status_code == 415


@pytest.mark.parametrize(
    ("content", "status"),
    [
        ("<broken", 422),
        ("<!DOCTYPE sld><sld/>", 422),
        (" " * (2 * 1024 * 1024 + 1), 413),
    ],
    ids=["corrupt", "doctype", "inflated"],
)
def test_reject_corrupt_deck(tmp_path, content, status):
    target = tmp_path / "bad.pptx"
    make_deck(target, content)
    with pytest.raises(HTTPException) as raised:
        presentation(target)
    assert raised.value.status_code == status
