"""plan-20261213-collab-overhaul：软件与模型分开，前端只能选择目录内的模型及档位，并暴露 CLI 状态路径。"""

import asyncio
import os
import time
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import select

from app.persistence.database import async_session_factory
from app.persistence.models.model_reg import Model, Provider, ProviderCredential

from . import cli

from .job import effective_context_window

NAMES = {"codex": "Codex", "antigravity": "Antigravity", "chatcoder": "ChatCoder"}
_cache = {}
_pending = {}


async def local_models():
    async with async_session_factory() as db:
        # plan-20261213-5：已有凭据行时沿用注册表的优先级，不把全停用的供应商列为可接入。
        has_creds = select(ProviderCredential.id).where(
            ProviderCredential.provider_id == Provider.id
        )
        has_enabled = has_creds.where(
            ProviderCredential.is_active.is_(True), ProviderCredential.status != "disabled"
        )
        rows = await db.execute(
            select(Model, Provider)
            .outerjoin(Provider, Model.provider_id == Provider.id)
            .where(
                Model.is_active.is_(True),
                (Model.provider_id.is_(None) | Provider.is_active.is_(True)),
                ~has_creds.exists() | has_enabled.exists(),
            )
            .order_by(Provider.sort_order, Model.provider_id, Model.id)
        )
        result = []
        for model, provider in rows:
            if model.api_format == "trae" and not (model.trae_meta or {}).get("is_available"):
                continue
            label = provider.name if provider else model.provider
            levels = [
                level for level in model.reasoning_efforts or [] if isinstance(level, str) and level
            ]
            result.append(
                dict(
                    id=str(model.id),
                    name=f"{label} / {model.name}" if label else model.name,
                    model_name=model.name,
                    provider_id=model.provider_id,
                    provider_name=label or "",
                    window=model.context_window,
                    efforts=levels,
                    default="medium" if "medium" in levels else next(iter(levels), ""),
                )
            )
        return result


async def probe(agent):
    info = dict(agent=agent, models=[], error="", installed=False, path="")
    try:
        if agent == "chatcoder":
            info["installed"] = True
            info["path"] = "内置引擎"
            info["models"] = await local_models()
        else:
            if agent == "codex":
                await asyncio.to_thread(cli.locate_codex)
            cmd = cli.executable(agent)
            info["installed"] = True
            info["path"] = " ".join(cmd)
            runner = cli.codex_models if agent == "codex" else cli.antigravity_models
            info["models"] = await asyncio.wait_for(runner(), 10)
        if not info["models"]:
            info["error"] = "请在设置中启用供应商和模型" if agent == "chatcoder" else "没有可用模型"
    except cli.AgentError as exc:
        prefix = ""
        if (
            agent == "antigravity"
            and not info["installed"]
            and os.getenv("LOCALAPPDATA")
            and (
                Path(os.environ["LOCALAPPDATA"]) / "Programs/antigravity/Antigravity.exe"
            ).is_file()
        ):
            prefix = "已发现桌面版。"
        info["error"] = prefix + str(exc)[:200]
    except asyncio.TimeoutError:
        info["error"] = "检测超时，请检查网络后重新扫描"
    except Exception:
        info["error"] = "读取模型失败，请检查版本和登录状态"
    return info


async def discover(agent, refresh=False):
    if agent == "chatcoder":
        return await probe(agent)
    if not refresh and agent in _cache:
        at, result = _cache[agent]
        if time.monotonic() - at < (300 if result["models"] else 10):
            return result
    if agent not in _pending:
        _pending[agent] = asyncio.create_task(probe(agent))
    task = _pending[agent]
    try:
        result = await asyncio.shield(task)
        _cache[agent] = time.monotonic(), result
        return result
    finally:
        if task.done() and _pending.get(agent) is task:
            _pending.pop(agent)


def invalidate(agent: str | None = None):
    if agent:
        _cache.pop(agent, None)
    else:
        _cache.clear()


async def validate(choices):
    agents = [c.agent for c in choices]
    if len(set(agents)) != len(agents):
        raise HTTPException(422, "每个软件只能选择一个模型")
    members = []
    for choice, info in zip(
        choices, await asyncio.gather(*(discover(a) for a in agents)), strict=True
    ):
        m = next((m for m in info["models"] if m["id"] == choice.model), None)
        if not m:
            raise HTTPException(422, info["error"] or "该模型已不可用，请重新扫描")
        effort = choice.effort or m.get("default") or ""
        if effort and effort not in m["efforts"]:
            raise HTTPException(422, "模型不支持这个思考深度")
        members.append(
            dict(
                agent=choice.agent,
                model=choice.model,
                name=m["name"],
                effort=effort,
                variant=m.get("variants", {}).get(effort, choice.model),
                window=effective_context_window(choice.agent, m.get("window"), choice.model, m["name"]),
            )
        )
    return members
