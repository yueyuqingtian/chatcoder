"""数据库连接配置路由（原调试路由已下线；仅保留数据库连接与权限策略）。"""
from __future__ import annotations

from fastapi import APIRouter, Depends, HTTPException
from pydantic import BaseModel
from sqlalchemy.ext.asyncio import AsyncSession

from app.persistence.database import get_db


# ── 数据库连接（配置页用）──


class DbConnCreate(BaseModel):
    project_id: int
    name: str
    kind: str
    host: str
    port: int | None = None
    database: str | None = None
    username: str | None = None
    password: str | None = None
    params: dict | None = None
    is_active: bool = False


class DbConnUpdate(BaseModel):
    name: str | None = None
    kind: str | None = None
    host: str | None = None
    port: int | None = None
    database: str | None = None
    username: str | None = None
    # 显式传 password 才更新；None 表示不改动
    password: str | None = None
    params: dict | None = None
    is_active: bool | None = None


class DbPolicyBody(BaseModel):
    allow_read: bool | None = None
    allow_write: bool | None = None
    allow_ddl: bool | None = None
    require_approval: bool | None = None
    row_limit: int | None = None
    timeout_s: int | None = None


db_router = APIRouter(prefix="/db", tags=["db"])


@db_router.get("/connections", response_model=list[dict])
async def list_db_connections(project_id: int, db: AsyncSession = Depends(get_db)):
    from app.services import db_connection_service as svc
    return await svc.list_connections(db, project_id)


@db_router.post("/connections", response_model=dict)
async def create_db_connection(body: DbConnCreate, db: AsyncSession = Depends(get_db)):
    from app.services import db_connection_service as svc
    try:
        cid = await svc.create_connection(
            db, project_id=body.project_id, name=body.name, kind=body.kind, host=body.host,
            port=body.port, database=body.database, username=body.username,
            password=body.password, params=body.params, is_active=body.is_active,
        )
    except ValueError as e:
        raise HTTPException(400, str(e))
    return {"ok": True, "id": cid}


@db_router.patch("/connections/{conn_id}", response_model=dict)
async def update_db_connection(conn_id: int, body: DbConnUpdate, db: AsyncSession = Depends(get_db)):
    from app.services import db_connection_service as svc
    try:
        ok = await svc.update_connection(db, conn_id, **body.model_dump(exclude_unset=True))
    except ValueError as e:
        raise HTTPException(400, str(e))
    if not ok:
        raise HTTPException(404, "连接不存在")
    return {"ok": True}


@db_router.delete("/connections/{conn_id}", response_model=dict)
async def delete_db_connection(conn_id: int, db: AsyncSession = Depends(get_db)):
    from app.services import db_connection_service as svc
    if not await svc.delete_connection(db, conn_id):
        raise HTTPException(404, "连接不存在")
    return {"ok": True}


@db_router.post("/connections/{conn_id}/test", response_model=dict)
async def test_db_connection(conn_id: int, db: AsyncSession = Depends(get_db)):
    from app.services import db_connection_service as svc
    try:
        return await svc.test_connection(db, conn_id)
    except ValueError as e:
        raise HTTPException(404, str(e))
    except Exception as e:  # noqa: BLE001 —— 连接失败原因要原样给用户看
        return {"ok": False, "error": str(e)}


@db_router.get("/policy", response_model=dict)
async def get_db_policy(project_id: int, db: AsyncSession = Depends(get_db)):
    from app.services import db_connection_service as svc
    return await svc.get_policy(db, project_id)


@db_router.put("/policy", response_model=dict)
async def set_db_policy(project_id: int, body: DbPolicyBody, db: AsyncSession = Depends(get_db)):
    from app.services import db_connection_service as svc
    return await svc.set_policy(db, project_id, **body.model_dump(exclude_unset=True))
