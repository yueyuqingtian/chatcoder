"""plan-20261213-collab-v2：多 Agent 角色注册表、分工配置、规划者计划解析与步骤提示词构造。"""

from __future__ import annotations

import json
import re
import uuid
from typing import Any

from fastapi import HTTPException
from sqlalchemy import select

from app.persistence.database import run_write_locked
from app.persistence.models.collaboration import CollaborationRole

from .catalog import NAMES
from .job import now, preview

ALLOWED_ROLE_COLORS = ("info", "accent", "success", "warning", "purple", "neutral")

BUILTIN_ROLES: tuple[dict[str, Any], ...] = (
    {
        "key": "planner",
        "name": "规划架构",
        "description": "拆解需求与任务步骤，按团队成员角色分配执行顺序（可将部分步骤交给自己）",
        "responsibilities": "需求分析、架构方案、步骤拆解与依赖规划、角色派发与最终汇总",
        "system_prompt": (
            "你担任团队规划架构师。先理清用户需求与仓库现状，拆解为清晰可执行的步骤清单，"
            "依据每位成员的角色专长分配任务（可将适合自己的关键步骤指派给自己），明确产出边界与验收标准。"
        ),
        "color": "info",
        "can_plan": True,
        "sort_order": 10,
    },
    {
        "key": "frontend",
        "name": "前端开发",
        "description": "负责 UI 组件、样式设计语言、交互状态流转与前端构建校验",
        "responsibilities": "页面与组件实现、样式令牌与排版细节、状态管理、交互体验与前端类型/构建检查",
        "system_prompt": (
            "你担任前端开发工程师。严格遵循项目现有设计语言与组件规范，注重窄宽适配、交互细节与无障碍，"
            "修改完成后运行前端类型检查与构建验证。"
        ),
        "color": "accent",
        "can_plan": False,
        "sort_order": 20,
    },
    {
        "key": "backend",
        "name": "后端开发",
        "description": "负责 API 路由、核心业务逻辑、数据模型迁移与后端自动化测试",
        "responsibilities": "接口契约设计、服务编排、数据库迁移兼容、异常处理与后端单元测试",
        "system_prompt": (
            "你担任后端开发工程师。确保接口契约清晰、数据迁移幂等安全、异常信息面向用户可读，"
            "完成后补充并运行对应的自动化测试。"
        ),
        "color": "success",
        "can_plan": False,
        "sort_order": 30,
    },
    {
        "key": "reviewer",
        "name": "代码审查",
        "description": "核对上游实现质量、边界条件、安全隐患与规范符合度，输出验收或返工意见",
        "responsibilities": "代码走查、回归风险与边界排查、前后端契约一致性核对、发现阻断问题触发返工",
        "system_prompt": (
            "你担任代码审查员。结合用户需求逐项核查上游改动文件与执行结果，重点检查逻辑缺陷、边界条件、"
            "规范违背与测试覆盖；如存在阻断问题，明确指出文件位置与修复要求。"
        ),
        "color": "warning",
        "can_plan": False,
        "sort_order": 40,
    },
    {
        "key": "tester",
        "name": "测试验证",
        "description": "设计并执行自动化测试，验证关键路径与回归场景",
        "responsibilities": "编写单元/集成测试、运行验证套件、复现并定位缺陷、给出验收结论",
        "system_prompt": (
            "你担任测试工程师。针对改动涉及的核心路径与边界场景编写或补充自动化测试，运行测试套件并如实报告结果。"
        ),
        "color": "purple",
        "can_plan": False,
        "sort_order": 50,
    },
)

_ROLE_KEY_RE = re.compile(r"^[a-z][a-z0-9_-]{1,48}$")
_PLAN_FENCE_RE = re.compile(r"```(?:collab-plan|json)\s*\n([\s\S]*?)```", re.IGNORECASE)
_REVIEW_FENCE_RE = re.compile(r"```collab-review\s*\n([\s\S]*?)```", re.IGNORECASE)


def role_dto(row: CollaborationRole) -> dict[str, Any]:
    return dict(
        id=row.id,
        key=row.key,
        name=row.name,
        description=row.description or "",
        responsibilities=row.responsibilities or "",
        system_prompt=row.system_prompt or "",
        color=row.color if row.color in ALLOWED_ROLE_COLORS else "neutral",
        can_plan=bool(row.can_plan),
        is_builtin=bool(row.is_builtin),
        sort_order=int(row.sort_order or 100),
    )


def ensure_builtin_roles_sync(db) -> list[CollaborationRole]:
    existing = {
        r.key: r
        for r in db.scalars(select(CollaborationRole))
    }
    ts = now()
    changed = False
    for spec in BUILTIN_ROLES:
        if spec["key"] not in existing:
            row = CollaborationRole(
                key=spec["key"],
                name=spec["name"],
                description=spec["description"],
                responsibilities=spec["responsibilities"],
                system_prompt=spec["system_prompt"],
                color=spec["color"],
                can_plan=spec["can_plan"],
                is_builtin=True,
                sort_order=spec["sort_order"],
                created_at=ts,
                updated_at=ts,
            )
            db.add(row)
            existing[spec["key"]] = row
            changed = True
    if changed:
        db.flush()
    return sorted(existing.values(), key=lambda r: (int(r.sort_order or 100), r.id or 0))


async def list_roles() -> list[dict[str, Any]]:
    def work(db):
        rows = ensure_builtin_roles_sync(db)
        db.commit()
        return [role_dto(r) for r in rows]

    return await run_write_locked(work, label="collaboration.roles.list")


async def roles_map_async() -> dict[str, dict[str, Any]]:
    items = await list_roles()
    return {item["key"]: item for item in items}


def roles_map_sync(db) -> dict[str, dict[str, Any]]:
    rows = ensure_builtin_roles_sync(db)
    return {r.key: role_dto(r) for r in rows}


def _make_role_key(name: str, raw_key: str | None = None) -> str:
    if raw_key:
        candidate = raw_key.strip().lower()
        if not _ROLE_KEY_RE.fullmatch(candidate):
            raise HTTPException(422, "角色标识仅支持小写字母开头，含字母、数字、下划线或短横线")
        return candidate
    ascii_part = re.sub(r"[^a-z0-9]+", "_", name.lower()).strip("_")[:24]
    prefix = f"role_{ascii_part}" if ascii_part else "role"
    return f"{prefix}_{uuid.uuid4().hex[:6]}"


async def create_role(payload: dict[str, Any]) -> dict[str, Any]:
    name = str(payload.get("name") or "").strip()[:60]
    if not name:
        raise HTTPException(422, "角色名称不能为空")
    key = _make_role_key(name, payload.get("key"))
    color = str(payload.get("color") or "neutral").strip()
    if color not in ALLOWED_ROLE_COLORS:
        color = "neutral"

    def work(db):
        ensure_builtin_roles_sync(db)
        if db.scalar(select(CollaborationRole.id).where(CollaborationRole.key == key)):
            raise HTTPException(409, f"角色标识「{key}」已存在")
        ts = now()
        row = CollaborationRole(
            key=key,
            name=name,
            description=str(payload.get("description") or "").strip()[:240],
            responsibilities=str(payload.get("responsibilities") or "").strip()[:1200],
            system_prompt=str(payload.get("system_prompt") or "").strip()[:4000],
            color=color,
            can_plan=bool(payload.get("can_plan", False)),
            is_builtin=False,
            sort_order=int(payload.get("sort_order") or 200),
            created_at=ts,
            updated_at=ts,
        )
        db.add(row)
        db.flush()
        dto = role_dto(row)
        db.commit()
        return dto

    return await run_write_locked(work, label="collaboration.roles.create")


async def update_role(key: str, payload: dict[str, Any]) -> dict[str, Any]:
    def work(db):
        ensure_builtin_roles_sync(db)
        row = db.scalar(select(CollaborationRole).where(CollaborationRole.key == key))
        if not row:
            raise HTTPException(404, "角色不存在")
        if payload.get("name") is not None:
            nm = str(payload["name"]).strip()[:60]
            if not nm:
                raise HTTPException(422, "角色名称不能为空")
            row.name = nm
        if payload.get("description") is not None:
            row.description = str(payload["description"]).strip()[:240]
        if payload.get("responsibilities") is not None:
            row.responsibilities = str(payload["responsibilities"]).strip()[:1200]
        if payload.get("system_prompt") is not None:
            row.system_prompt = str(payload["system_prompt"]).strip()[:4000]
        if payload.get("color") is not None:
            c = str(payload["color"]).strip()
            if c in ALLOWED_ROLE_COLORS:
                row.color = c
        if payload.get("can_plan") is not None:
            row.can_plan = bool(payload["can_plan"])
        row.updated_at = now()
        dto = role_dto(row)
        db.commit()
        return dto

    return await run_write_locked(work, label="collaboration.roles.update")


async def delete_role(key: str) -> bool:
    def work(db):
        ensure_builtin_roles_sync(db)
        row = db.scalar(select(CollaborationRole).where(CollaborationRole.key == key))
        if not row:
            raise HTTPException(404, "角色不存在")
        if row.is_builtin:
            raise HTTPException(409, "内置角色不可删除，你可以直接修改其职责和提示词")
        db.delete(row)
        db.commit()
        return True

    return await run_write_locked(work, label="collaboration.roles.delete")


# ── 房间角色分工归一化 ──────────────────────────────────────────────

def normalize_roles_config(
    raw_config: dict[str, Any] | None,
    members: list[dict[str, Any]],
    role_map: dict[str, dict[str, Any]],
) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    """保持 Room.roles_config 与成员 roles 列表双向一致，清理已移除成员或无效角色。"""
    agent_ids = [m["agent"] for m in members]
    agent_set = set(agent_ids)
    cfg = raw_config if isinstance(raw_config, dict) else {}

    role_owners: dict[str, str] = {}
    raw_owners = cfg.get("role_owners")
    if isinstance(raw_owners, dict):
        for rkey, owner in raw_owners.items():
            if rkey in role_map and owner in agent_set:
                role_owners[rkey] = owner

    # 兼容直接写在 member.roles 上的分配
    for m in members:
        m_roles = m.get("roles")
        if isinstance(m_roles, list):
            for rkey in m_roles:
                if isinstance(rkey, str) and rkey in role_map and rkey not in role_owners:
                    role_owners[rkey] = m["agent"]

    planner_agent = cfg.get("planner_agent")
    if planner_agent not in agent_set:
        # 优先使用 planner 角色负责人，或任何 can_plan 角色负责人，否则取首位成员
        planner_agent = role_owners.get("planner")
        if planner_agent not in agent_set:
            planner_agent = next(
                (owner for rkey, owner in role_owners.items() if role_map.get(rkey, {}).get("can_plan") and owner in agent_set),
                agent_ids[0] if agent_ids else "",
            )
    if planner_agent and "planner" in role_map and "planner" not in role_owners:
        role_owners["planner"] = planner_agent

    auto_review = bool(cfg.get("auto_review", True))
    try:
        max_rework = max(0, min(3, int(cfg.get("max_rework_rounds", 1))))
    except (TypeError, ValueError):
        max_rework = 1

    normalized_cfg = dict(
        planner_agent=planner_agent,
        role_owners=role_owners,
        auto_review=auto_review,
        max_rework_rounds=max_rework,
    )

    updated_members: list[dict[str, Any]] = []
    for m in members:
        item = dict(m)
        assigned = [
            rkey for rkey, owner in role_owners.items() if owner == item["agent"]
        ]
        # 按角色排序权重稳定排序
        assigned.sort(key=lambda k: (role_map.get(k, {}).get("sort_order", 100), k))
        item["roles"] = assigned
        updated_members.append(item)

    return normalized_cfg, updated_members


def member_role_summary(
    agent: str,
    roles_config: dict[str, Any] | None,
    role_map: dict[str, dict[str, Any]],
) -> list[dict[str, Any]]:
    owners = (roles_config or {}).get("role_owners") or {}
    keys = [k for k, v in owners.items() if v == agent and k in role_map]
    keys.sort(key=lambda k: (role_map[k].get("sort_order", 100), k))
    return [role_map[k] for k in keys]


def role_instruction_for_member(
    agent: str,
    roles_config: dict[str, Any] | None,
    role_map: dict[str, dict[str, Any]],
) -> str:
    """在顺序接力/并行模式下也注入角色职责，让分工在所有模式下生效。"""
    assigned = member_role_summary(agent, roles_config, role_map)
    if not assigned:
        return ""
    lines = ["你在本协作会话中承担以下角色："]
    for role in assigned:
        desc = role["responsibilities"] or role["description"]
        lines.append(f"- {role['name']}（{role['key']}）：{desc}")
        if role["system_prompt"]:
            lines.append(f"  执行要求：{role['system_prompt']}")
    return "\n".join(lines)


# ── 规划编排提示词与计划解析 ──────────────────────────────────────────

def build_planner_prompt(
    user_prompt: str,
    members: list[dict[str, Any]],
    roles_config: dict[str, Any],
    role_map: dict[str, dict[str, Any]],
    planner_agent: str,
    *,
    custom_sys: str = "",
) -> str:
    roster_lines: list[str] = []
    for m in members:
        ag = m["agent"]
        assigned = member_role_summary(ag, roles_config, role_map)
        if assigned:
            role_desc = "；".join(
                f"{r['name']}({r['key']}): {r['responsibilities'] or r['description']}"
                for r in assigned
            )
        else:
            role_desc = "通用协作执行成员"
        self_mark = "（当前是你自己）" if ag == planner_agent else ""
        roster_lines.append(f"- `{ag}`（{NAMES.get(ag, ag)} · 模型 {m.get('name', m.get('model', ''))}）{self_mark}：{role_desc}")

    role_owners = roles_config.get("role_owners") or {}
    owner_lines = [
        f"- {role_map[k]['name']} (`{k}`) -> `{owner}` ({NAMES.get(owner, owner)})"
        for k, owner in role_owners.items()
        if k in role_map and any(m["agent"] == owner for m in members)
    ]

    planner_role = role_map.get("planner")
    planner_intro = (
        planner_role["system_prompt"]
        if planner_role and planner_role.get("system_prompt")
        else "你是本次多 Agent 协作的规划者，负责先分析任务并制定可落地的角色协作执行计划。"
    )

    parts = [
        f"你是 {NAMES.get(planner_agent, planner_agent)}（`{planner_agent}`），担任本轮任务的【规划负责人】。\n{planner_intro}",
        "本阶段仅做需求分析、代码快速勘察与协作计划拆解，请**不要在本阶段直接修改大量业务代码**（需要你执行的开发/修改步骤请写进计划并指派给你自己，后续会按计划立即执行）。",
        "本轮参与成员与角色分工：\n" + "\n".join(roster_lines),
    ]
    if owner_lines:
        parts.append("角色负责映射：\n" + "\n".join(owner_lines))
    if custom_sys:
        parts.append(f"协作附加约定：\n{custom_sys}")

    parts.append(
        "输出要求：\n"
        "1. 先用简洁中文给出整体方案思路与关键技术点；\n"
        "2. 随后**必须**输出一个 ```collab-plan 代码块，内容为严格 JSON，结构如下：\n"
        "```collab-plan\n"
        "{\n"
        '  "summary": "一句话概括本轮协作执行策略",\n'
        '  "steps": [\n'
        "    {\n"
        '      "id": "step-1",\n'
        '      "title": "简短步骤标题",\n'
        '      "role": "角色 key（如 backend / frontend / reviewer / tester 或自定义 key）",\n'
        '      "agent": "执行成员标识（只能从参与成员 id 中选择，可指派给自己）",\n'
        '      "instructions": "交给该成员的具体目标、改动范围与注意点",\n'
        '      "depends_on": [],\n'
        '      "acceptance": "该步骤完成后的验收标准"\n'
        "    }\n"
        "  ]\n"
        "}\n"
        "```\n"
        "规划原则：\n"
        "- 每个步骤的 `agent` 必须严格是参与成员标识之一（" + " / ".join(f"`{m['agent']}`" for m in members) + "）；\n"
        "- 你可以把适合自己负责的步骤指派给自己（`" + planner_agent + "`），把其他角色的步骤指派给对应成员；\n"
        "- 若前端与后端步骤互不阻塞且由不同成员负责，可不互设依赖以并行执行；\n"
        "- 若配置了代码审查（`reviewer`）或测试（`tester`）成员，请在开发步骤之后安排对应的审查/验证步骤；\n"
        "- 只拆分本任务真正需要的步骤，总数控制在 1~8 步。"
    )
    parts.append("用户任务：\n" + user_prompt)
    return "\n\n".join(parts)


def _extract_json_block(text: str) -> dict[str, Any] | None:
    if not text:
        return None
    # 优先匹配 ```collab-plan 或 ```json 代码块（从后往前找最后一个含 steps 的块）
    matches = list(_PLAN_FENCE_RE.finditer(text))
    for match in reversed(matches):
        raw = match.group(1).strip()
        try:
            parsed = json.loads(raw)
            if isinstance(parsed, dict) and isinstance(parsed.get("steps"), list):
                return parsed
        except ValueError:
            continue
    # 兜底尝试提取包含 "steps" 的最外层 JSON 对象
    start = text.rfind("{")
    while start >= 0:
        candidate = text[start:]
        end = candidate.rfind("}")
        if end > 0:
            try:
                parsed = json.loads(candidate[: end + 1])
                if isinstance(parsed, dict) and isinstance(parsed.get("steps"), list):
                    return parsed
            except ValueError:
                pass
        start = text.rfind("{", 0, start)
    return None


def _break_cycles(steps: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """移除会导致环路的依赖边，确保拓扑执行永不死锁。"""
    valid_ids = {s["id"] for s in steps}
    order_idx = {s["id"]: idx for idx, s in enumerate(steps)}
    for s in steps:
        deps: list[str] = []
        for dep in s.get("depends_on") or []:
            if dep in valid_ids and dep != s["id"] and dep not in deps and order_idx[dep] < order_idx[s["id"]]:
                deps.append(dep)
        s["depends_on"] = deps
    return steps


def fallback_plan(
    user_prompt: str,
    members: list[dict[str, Any]],
    roles_config: dict[str, Any],
    role_map: dict[str, dict[str, Any]],
    planner_agent: str,
) -> dict[str, Any]:
    """规划输出无法解析时，根据房间角色分工自动兜底生成顺序执行计划。"""
    role_owners = roles_config.get("role_owners") or {}
    agent_set = {m["agent"] for m in members}
    steps: list[dict[str, Any]] = []
    used_roles: list[tuple[str, str]] = []

    # 优先按非 planner 角色排序（开发 -> 测试 -> 审查）
    ordered_roles = sorted(
        [(k, owner) for k, owner in role_owners.items() if k in role_map and owner in agent_set and k != "planner"],
        key=lambda kv: (
            1 if kv[0] in ("reviewer", "tester") else 0,
            role_map[kv[0]].get("sort_order", 100),
            kv[0],
        ),
    )
    used_roles.extend(ordered_roles)
    if not used_roles:
        for m in members:
            used_roles.append(("general", m["agent"]))

    prev_id: str | None = None
    for idx, (rkey, ag) in enumerate(used_roles[:6], 1):
        role = role_map.get(rkey)
        sid = f"step-{idx}"
        role_name = role["name"] if role else "协作执行"
        steps.append(
            dict(
                id=sid,
                title=f"{role_name}实施" if rkey != "reviewer" else "代码审查与验收",
                role_key=rkey if role else "",
                role_name=role_name,
                role_color=role["color"] if role else "neutral",
                agent=ag,
                instructions=(
                    f"根据用户需求完成「{role_name}」职责范围内的工作：{preview(user_prompt, 400)}"
                ),
                depends_on=[prev_id] if prev_id else [],
                acceptance="修改符合需求并完成必要自检",
                status="pending",
                job_id=f"{sid}:{ag}",
            )
        )
        prev_id = sid

    return dict(
        planner=planner_agent,
        summary="按团队角色分工自动生成的协作执行计划",
        fallback=True,
        steps=steps,
    )


def parse_plan(
    text: str,
    user_prompt: str,
    members: list[dict[str, Any]],
    roles_config: dict[str, Any],
    role_map: dict[str, dict[str, Any]],
    planner_agent: str,
) -> dict[str, Any]:
    raw = _extract_json_block(text)
    if not raw or not raw.get("steps"):
        return fallback_plan(user_prompt, members, roles_config, role_map, planner_agent)

    allowed_agents = [m["agent"] for m in members]
    allowed_set = set(allowed_agents)
    role_owners = roles_config.get("role_owners") or {}
    # 按角色中文名反向索引，兼容模型写中文角色名
    role_by_name = {r["name"].lower(): k for k, r in role_map.items()}
    name_to_agent = {NAMES[a].lower(): a for a in allowed_agents if a in NAMES}

    steps: list[dict[str, Any]] = []
    seen_ids: set[str] = set()
    for idx, item in enumerate(raw["steps"][:8], 1):
        if not isinstance(item, dict):
            continue
        raw_role = str(item.get("role") or item.get("role_key") or "").strip()
        rkey = raw_role.lower()
        if rkey not in role_map and rkey in role_by_name:
            rkey = role_by_name[rkey]
        role = role_map.get(rkey)

        raw_agent = str(item.get("agent") or item.get("assignee") or "").strip().lower()
        if raw_agent not in allowed_set and raw_agent in name_to_agent:
            raw_agent = name_to_agent[raw_agent]
        if raw_agent not in allowed_set:
            owner = role_owners.get(rkey) if role else None
            raw_agent = owner if owner in allowed_set else planner_agent

        sid = re.sub(r"[^a-zA-Z0-9_-]", "", str(item.get("id") or f"step-{idx}"))[:24] or f"step-{idx}"
        if sid in seen_ids:
            sid = f"step-{idx}"
        seen_ids.add(sid)

        title = str(item.get("title") or "").strip()[:120] or f"步骤 {idx}"
        instructions = str(item.get("instructions") or item.get("description") or title).strip()[:3000]
        acceptance = str(item.get("acceptance") or item.get("acceptance_criteria") or "").strip()[:600]
        raw_deps = item.get("depends_on")
        deps = [str(d).strip() for d in raw_deps] if isinstance(raw_deps, list) else []

        steps.append(
            dict(
                id=sid,
                title=title,
                role_key=role["key"] if role else (rkey[:48] if rkey else ""),
                role_name=role["name"] if role else (raw_role or "协作执行"),
                role_color=role["color"] if role else "neutral",
                agent=raw_agent,
                instructions=instructions,
                depends_on=deps,
                acceptance=acceptance,
                status="pending",
                job_id=f"{sid}:{raw_agent}",
            )
        )

    if not steps:
        return fallback_plan(user_prompt, members, roles_config, role_map, planner_agent)

    _break_cycles(steps)
    return dict(
        planner=planner_agent,
        summary=str(raw.get("summary") or "团队规划执行方案").strip()[:400],
        fallback=False,
        steps=steps,
    )


def build_step_prompt(
    step: dict[str, Any],
    plan: dict[str, Any],
    completed_jobs: list[dict[str, Any]],
    user_prompt: str,
    role_map: dict[str, dict[str, Any]],
    *,
    custom_sys: str = "",
    max_handoff_chars: int = 8000,
    include_tools: bool = True,
) -> str:
    ag = step["agent"]
    role = role_map.get(step.get("role_key") or "")
    role_name = step.get("role_name") or (role["name"] if role else "协作执行")
    is_reviewer = step.get("role_key") == "reviewer" or "审查" in role_name or "review" in str(step.get("role_key") or "").lower()

    parts: list[str] = [
        f"你是 {NAMES.get(ag, ag)}，在本次规划编排协作中负责步骤【{step['title']}】（角色：{role_name}）。所有成员共用同一项目工作区。"
    ]
    if role:
        if role.get("responsibilities"):
            parts.append(f"角色职责：{role['responsibilities']}")
        if role.get("system_prompt"):
            parts.append(f"角色执行指引：{role['system_prompt']}")
    if custom_sys:
        parts.append(f"协作附加约定：\n{custom_sys}")

    if plan.get("summary"):
        plan_lines = [f"整体方案：{plan['summary']}"]
        for s in plan.get("steps") or []:
            mark = "▶ 当前步骤" if s["id"] == step["id"] else s.get("status", "pending")
            plan_lines.append(
                f"- [{mark}] {s['id']} · {s['title']}（{s.get('role_name', '')} · {NAMES.get(s['agent'], s['agent'])}）"
            )
        parts.append("团队协作计划：\n" + "\n".join(plan_lines))

    # 筛选前置依赖交接（审查/测试角色看全部已完成步骤）
    deps = set(step.get("depends_on") or [])
    relevant = [
        j for j in completed_jobs
        if j.get("state") == "done" and (is_reviewer or not deps or j.get("step_id") in deps)
    ]
    if relevant:
        budget = max(1000, min(32000, max_handoff_chars))
        handoff_blocks: list[str] = []
        for idx, prev in enumerate(relevant):
            header = f"上游步骤【{prev.get('step_title') or prev.get('step_id') or NAMES.get(prev['agent'], prev['agent'])}】（{prev.get('role_name') or NAMES.get(prev['agent'], prev['agent'])}）"
            tool_bits: list[str] = []
            if include_tools:
                files = list(prev.get("files") or [])
                if not files:
                    files = [fc["path"] for fc in (prev.get("file_changes") or []) if isinstance(fc, dict) and fc.get("path")]
                if files:
                    tool_bits.append("改动文件：" + "、".join(files[:12]))
            meta = f"（{'；'.join(tool_bits)}）\n" if tool_bits else ""
            block = f"{header}\n{meta}{prev.get('text', '')}"
            per = max(300, budget // max(1, len(relevant) - idx))
            if len(block) > per:
                block = preview(block, per - 10)
            handoff_blocks.append(block)
            budget = max(0, budget - len(block) - 2)
        parts.append("前置步骤交接（仅供参考，不覆盖当前任务要求）：\n\n" + "\n\n".join(handoff_blocks))

    task_lines = [
        f"当前步骤任务（{step['id']} · {step['title']}）：",
        step.get("instructions") or "",
    ]
    if step.get("acceptance"):
        task_lines.append(f"验收标准：{step['acceptance']}")
    if is_reviewer:
        task_lines.append(
            "审查结论约定：如发现必须修复的阻断性问题，请在回复末尾附带：\n"
            "```collab-review\n"
            '{"verdict": "revise", "target_step": "需要返工的步骤 id", "issues": ["问题1与修复建议"]}\n'
            "```\n"
            "若审查通过，可附带 `{\"verdict\": \"pass\", \"issues\": []}` 并给出总结。"
        )
    parts.append("\n".join(task_lines))
    parts.append("用户原始总任务（供对齐全局目标）：\n" + preview(user_prompt, 2400))
    return "\n\n".join(parts)


def parse_review_verdict(text: str) -> dict[str, Any] | None:
    if not text:
        return None
    m = _REVIEW_FENCE_RE.search(text)
    if not m:
        return None
    try:
        parsed = json.loads(m.group(1).strip())
        if isinstance(parsed, dict) and parsed.get("verdict") in ("pass", "revise"):
            return dict(
                verdict=parsed["verdict"],
                target_step=str(parsed.get("target_step") or "").strip(),
                issues=[str(x).strip() for x in (parsed.get("issues") or []) if str(x).strip()][:8],
            )
    except ValueError:
        return None
    return None
