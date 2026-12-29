"""FastAPI 应用工厂（v2）。"""

import os
from contextlib import asynccontextmanager

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

from app.core.config import settings
from app.core.logging import setup_logging
from app.gateway.routers import (
    antigravity_auth,
    collaboration,
    archive,
    approvals,
    browser_data,
    community,
    debug,
    desktop,
    diagnostics,
    exec_policy,
    hooks,
    kiro_auth,
    market,
    memories,
    microapps,
    microapps_ext,
    models,
    permission_profiles,
    plugins,
    profiles,
    projects,
    providers,
    git,
    scheduled,
    sessions,
    settings as settings_routes,
    skills_mcp,
    subagents,
    # plan-156-619 S10：后续任务建议（消息流底部卡片）
    suggestions,
    symbol_index,
    ta3_auth,
    trae_auth,
    turns,
    upload,
    usage,
    workbuddy_auth,
    workflows,
    workspace,
)
from app.gateway.ws import ws_router
from app.persistence.desktop_boot import take_startup_watch


def repair_stale_rows(s) -> tuple[int, int]:
    """plan-565-2323 G9：把「所属轮次已结束、子代理任务却仍非终态」的残留收尾。

    事故复盘：停止 / 超时的终态路径从不批量收尾子任务（engine 在 active=False 时跳过收尾），
    而启动修复原先只扫 `Turn.status == "running"`；turn 已是终态时其下 `tasks.status='in_progress'`
    永远没人清理，前端据此把会话锁成 busy（输入框一直停在停止态、发不出消息）。

    范围（实测校准，plan-565-2323 偏差记录）：**只处理子代理任务（agents.kind='sub'）与其 agent 行**。
    原方案还打算连主任务的 pending/running 一起清，但在真实库上核到 169 条残留里只有 2 条是子代理
    任务，另外 167 条是主任务的步骤——它们前端本来就不算「子代理运行中」，清了只会把历史会话里
    一批无关任务改成「已取消」，属无收益的可见改动。收窄后事故会话照样解锁。

    只做一次性平移，不新增迁移；由启动流程经 WriteEngine 单写线程调用，也可被测试直接调用。
    返回（收尾的子任务数, 收尾的子代理数）。
    """
    from sqlalchemy import or_, select

    from app.persistence.models.agent import Agent
    from app.persistence.models.task import Task
    from app.persistence.models.turn import Turn

    # inner join agents 即「只取有归属子代理的任务」，主任务（agent_id 为空或 kind='main'）不受影响
    open_tasks = s.execute(
        select(Task)
        .join(Agent, Agent.id == Task.agent_id)
        .join(Turn, Turn.id == Task.turn_id)
        .where(Agent.kind == "sub",
               Task.status.in_(["proposed", "pending", "running", "in_progress"]),
               or_(Turn.status.is_(None), Turn.status != "running"))
    ).scalars().all()
    for task in open_tasks:
        task.status = "cancelled"
        task.note = task.note or "所属轮次已结束，残留任务已收尾"
    # 子代理 agent 行同理：所属 turn 已终态却仍标 idle/running 的一并收尾。
    stale_agents = s.execute(
        select(Agent)
        .join(Turn, Turn.id == Agent.turn_id)
        .where(Agent.kind == "sub",
               Agent.status.in_(["idle", "running"]),
               or_(Turn.status.is_(None), Turn.status != "running"))
    ).scalars().all()
    for agent in stale_agents:
        agent.status = "terminated"
    if open_tasks or stale_agents:
        s.commit()
    return len(open_tasks), len(stale_agents)


@asynccontextmanager
async def lifespan(app: FastAPI):
    setup_logging(debug=settings.debug)
    # 桌面已完成首轮；只有同一进程、同一次启动且只读观察值未变才省去重复步骤。
    watch = take_startup_watch(app)
    try:
        from app.persistence.database import init_db, async_session_factory
        from app.persistence.migrations import run_migrations
        from app.persistence.seed import seed

        if watch.repeat():
            await init_db()
        await collaboration.runtime.recover()
        # 幂等补列(与打包入口 run_server.py 保持一致)
        async with async_session_factory() as db:
            if watch.repeat():
                await run_migrations(db)
            from sqlalchemy import select
            from app.persistence.models.turn import Turn
            from app.persistence.models.task import Task
            from app.persistence.models.agent import Agent
            from datetime import datetime, timezone

            stale = list(
                (await db.execute(select(Turn).where(Turn.status == "running"))).scalars().all()
            )
            if stale:
                # 启动修复：running → interrupted / 任务 cancelled / agent terminated
                # 经 WriteEngine 单写线程（无锁单写者；async db 仅读）
                from app.persistence.database import run_write_locked

                def _persist(s):
                    for turn in stale:
                        t = s.get(Turn, turn.id)
                        if t is None:
                            continue
                        t.status = "interrupted"
                        t.summary = t.summary or "应用关闭时任务已停止"
                        t.completed_at = t.completed_at or datetime.now(timezone.utc).isoformat()
                        rows = s.execute(
                            select(Task).where(
                                Task.turn_id == turn.id,
                                Task.status.in_(["proposed", "pending", "running", "in_progress"]),
                            )
                        )
                        for task in rows.scalars().all():
                            if task.status != "cancelled":
                                task.status = "cancelled"
                                task.note = task.note or "应用关闭时任务已停止"
                        agents = s.execute(
                            select(Agent).where(Agent.turn_id == turn.id, Agent.status == "running")
                        )
                        for agent in agents.scalars().all():
                            agent.status = "terminated"
                    s.commit()

                await run_write_locked(_persist, label="startup.repair")

            from app.persistence.database import run_write_locked as _write_locked

            try:
                _residue = await _write_locked(repair_stale_rows, label="startup.repair_residue")
                if _residue and any(_residue):
                    import logging as _lg

                    _lg.getLogger(__name__).info(
                        "启动修复：残留子任务 %s 条 / 残留子代理 %s 条已收尾", *_residue)
            except Exception:  # noqa: BLE001 — 修复失败不阻塞启动
                import logging as _lg2

                _lg2.getLogger(__name__).warning("启动修复：残留行收尾失败（不阻塞启动）", exc_info=True)
        if watch.repeat():
            await seed()
        watch.close()
        # plan-20261106-ta3-080：远端登录态校验不占用应用启动关键路径。
        from app.auth.ta3.session import validate_sessions
        import asyncio
        ta3_validation = asyncio.create_task(validate_sessions())

        # 启动时自动扫描一次外部工具技能目录（skills CLI / Claude / Codex 等），
        # 这样用户无需手动点「刷新扫描」即可在「拓展 → 技能」看到已安装的技能。
        # 失败不阻塞服务启动。
        try:
            import logging

            from app.services import skill_service
            from app.services import project_service

            async with async_session_factory() as scan_db:
                _projects = await project_service.list_projects(scan_db)
                _ws = (getattr(_projects[0], "path", None) or None) if _projects else None
                _res = await skill_service.sync_scanned_skills(scan_db, _ws)
            logging.getLogger(__name__).info("启动技能扫描完成: %s", _res)
        except Exception:  # noqa: BLE001
            import logging

            logging.getLogger(__name__).exception("启动技能扫描失败（不阻塞服务）")

        # plan-308-1542 修复：启动时自愈"git 侧已不存在、数据库仍登记"的失效工作树。
        # 用户反馈：分支与目录已被删除后，左面板仍显示该工作树且删不掉（僵尸项）。
        # 失败不阻塞服务启动。
        try:
            import logging

            from app.services import worktree_service

            async with async_session_factory() as cleanup_db:
                _res = await worktree_service.cleanup_stale_worktrees(cleanup_db)
            if _res.get("cleaned"):
                logging.getLogger(__name__).info("启动工作树自愈完成: %s", _res)
        except Exception:  # noqa: BLE001
            import logging

            logging.getLogger(__name__).exception("启动工作树自愈失败（不阻塞服务）")

        # plan-230-1144 M1.1: 启动定时任务调度循环（此前该表无任何消费者，任务永不执行）
        try:
            from app.services import scheduler_loop

            await scheduler_loop.start()
        except Exception:  # noqa: BLE001
            import logging

            logging.getLogger(__name__).exception("定时任务调度循环启动失败（不阻塞服务）")
        # plan-248-1258 M2.6: 启动 WorkBuddy 每日自动签到循环（打开软件后后台自动签到）
        try:
            from app.services import workbuddy_checkin

            await workbuddy_checkin.start()
        except Exception:  # noqa: BLE001
            import logging

            logging.getLogger(__name__).exception("WorkBuddy 自动签到循环启动失败（不阻塞服务）")
        # plan-248-1258 M3.1: 启动符号索引自动增量循环（已开启索引的工作区保持最新）
        try:
            from app.services import symbol_index_manager

            await symbol_index_manager.start()
        except Exception:  # noqa: BLE001
            import logging

            logging.getLogger(__name__).exception("符号索引自动增量循环启动失败（不阻塞服务）")
        # 工作流运行时：启动恢复扫描（运行中的节点转为可续跑）+ 后台调度循环
        try:
            from app.orchestration.workflow import service as workflow_service

            await workflow_service.start_background()
        except Exception:  # noqa: BLE001
            import logging

            logging.getLogger(__name__).exception("工作流运行时启动失败（不阻塞服务）")
    except Exception as e:  # noqa: BLE001
        import logging

        logging.getLogger(__name__).exception("数据库初始化失败: %s", e)
    finally:
        watch.close()
    yield
    await collaboration.runtime.shutdown()
    if "ta3_validation" in locals():
        ta3_validation.cancel()
        await asyncio.gather(ta3_validation, return_exceptions=True)
    # 工作流调度循环先停（在途节点随进程结束，下次启动由恢复扫描转为可续跑）
    try:
        from app.orchestration.workflow import service as workflow_service

        await workflow_service.stop_background()
    except Exception:
        import logging

        logging.getLogger(__name__).debug("shutdown workflow loop failed", exc_info=True)
    # plan-230-1144 M1.1: 先停调度循环，再排空写缓冲
    try:
        from app.services import scheduler_loop

        await scheduler_loop.stop()
    except Exception:
        import logging

        logging.getLogger(__name__).debug("shutdown scheduler loop failed", exc_info=True)
    # plan-248-1258 M2.6: 停止 WorkBuddy 自动签到循环
    try:
        from app.services import workbuddy_checkin

        await workbuddy_checkin.stop()
    except Exception:
        import logging

        logging.getLogger(__name__).debug("shutdown workbuddy checkin loop failed", exc_info=True)
    # plan-248-1258 M3.1: 停止符号索引自动增量循环
    try:
        from app.services import symbol_index_manager

        await symbol_index_manager.stop()
    except Exception:
        import logging

        logging.getLogger(__name__).debug("shutdown symbol index loop failed", exc_info=True)
    # 优雅关停：排空 write-behind 缓冲，避免未落库消息在进程退出时丢失。
    try:
        from app.persistence.write_behind import write_behind

        await write_behind.shutdown()
    except Exception:
        logging.getLogger(__name__).debug("shutdown drain write-behind failed", exc_info=True)
    # plan-20261020-bgtask：服务关停时终止全部后台命令，避免 dev server 等成为占着端口的孤儿
    try:
        from app.orchestration.tools.bg_process import bg_process_registry

        await bg_process_registry.kill_all()
    except Exception:
        import logging

        logging.getLogger(__name__).debug("shutdown kill bg processes failed", exc_info=True)
    # plan-334-1661: 停止桌面操控内核子进程。
    # 必须显式关停：内核是长驻子进程，若只让父进程退出，在部分场景下它会残留
    # （Windows 无进程组级联退出），既占着命名管道也让下次启动连到旧实例。
    try:
        from app.core.desktop_env import shutdown_desktop_core

        await shutdown_desktop_core()
    except Exception:
        logging.getLogger(__name__).debug("shutdown desktop core failed", exc_info=True)

    from app.persistence.database import engine, io_engine
    if io_engine is not engine:
        await io_engine.dispose()
    await engine.dispose()


def create_app() -> FastAPI:
    app = FastAPI(
        title="chatcoder API",
        version="0.4.0",
        description="AI 编码代理工作台 - 服务端（v2 项目任务驱动）",
        lifespan=lifespan,
        debug=settings.debug,
    )

    from app.core.http_stats import HttpStats
    app.add_middleware(HttpStats)
    if settings.cors_allow_all:
        app.add_middleware(
            CORSMiddleware,
            allow_origin_regex=".*",
            allow_credentials=False,
            allow_methods=["*"],
            allow_headers=["*"],
        )
    else:
        app.add_middleware(
            CORSMiddleware,
            allow_origins=settings.cors_origin_list,
            allow_credentials=True,
            allow_methods=["*"],
            allow_headers=["*"],
        )

    # 统一错误响应（规范 §4.8）
    @app.exception_handler(StarletteHTTPException)
    async def http_exc_handler(request: Request, exc: StarletteHTTPException):
        error: dict = {"code": f"http_{exc.status_code}", "message": str(exc.detail)}
        # 结构化的详情（例如工作流开始前的改动文件清单、模板的校验错误）原样保留，界面据此分支处理
        if isinstance(exc.detail, (dict, list)):
            error["detail"] = exc.detail
        return JSONResponse(status_code=exc.status_code, content={"error": error})

    @app.exception_handler(RequestValidationError)
    async def validation_exc_handler(request: Request, exc: RequestValidationError):
        return JSONResponse(
            status_code=422,
            content={
                "error": {
                    "code": "validation_error",
                    "message": "请求参数错误",
                    "detail": exc.errors(),
                }
            },
        )

    @app.exception_handler(Exception)
    async def unhandled_exc_handler(request: Request, exc: Exception):
        import logging

        logging.getLogger("app").exception("未处理异常: %s", exc)
        return JSONResponse(
            status_code=500,
            content={"error": {"code": "internal_error", "message": str(exc)[:300]}},
        )

    # 路由
    from app.gateway.api_groups import include_api
    # First hits have no preceding API groups to eliminate.
    app.include_router(projects.router, prefix="/api", tags=["projects"])
    include_api(app, sessions.router, tags=["sessions"])
    # plan-156-619 S10：后续任务建议（消息流底部卡片）
    include_api(app, suggestions.router, tags=["suggestions"])
    include_api(app, git.router, tags=["git"])
    # plan-20261014-fix4：归档页批量永久删除（项目 / 会话及全部关联数据，一次请求完成）
    include_api(app, archive.router, tags=["archive"])
    include_api(app, turns.router, tags=["turns"])
    include_api(app, models.router, tags=["models"])
    include_api(app, providers.router, tags=["providers"])
    include_api(app, scheduled.router, tags=["scheduled"])
    include_api(app, profiles.router, tags=["profiles"])
    include_api(app, permission_profiles.router, tags=["permission-profiles"])
    include_api(app, exec_policy.router, tags=["exec-policy"])
    include_api(app, hooks.router, tags=["hooks"])
    include_api(app, memories.router, tags=["memories"])
    include_api(app, plugins.router, tags=["plugins"])
    # plan-41-198：拓展页市场目录（内置精选 + 本机真实项）/ 已安装聚合计数
    include_api(app, market.router, tags=["market"])
    # plan-693-2868 §6.5 / §7 P5：社区微应用（只读索引 + 下载安装；发布与撤回走 Electron IPC）
    include_api(app, community.router, tags=["community"])
    # plan-693-2868 §6.5 / §7 P4：本机微应用库管理（list / detail / validate / remove / import）
    include_api(app, microapps.router, tags=["microapps"])
    # protocol 13-external-microapps §2：外置微应用只读接入（生进程与端口归 Electron 主进程）
    include_api(app, microapps_ext.router, tags=["microapps-ext"])
    # 调试路由已下线；仅保留数据库连接配置路由。
    include_api(app, debug.db_router, tags=["db"])
    # plan-334-1661：电脑操控（操作路线管理 + 内核状态）
    include_api(app, desktop.router, tags=["desktop"])
    # plan-771-3177：内置浏览器书签与历史（跨会话全局共享）
    include_api(app, browser_data.router, tags=["browser"])
    include_api(app, skills_mcp.router, tags=["skills-mcp"])
    include_api(app, settings_routes.router, tags=["settings"])
    include_api(app, usage.router, tags=["usage"])
    # plan-522-2209：当前未决的审批 / 提问摘要——前端建全局连接后据此重建跨会话等待索引
    include_api(app, approvals.router, tags=["approvals"])
    include_api(app, subagents.router, tags=["subagents"])
    # plan-474-2105：运行时并发上限只读接口（/api/runtime/limits）
    include_api(app, subagents.limits_router, tags=["runtime"])
    include_api(app, workflows.router, tags=["workflows"])
    include_api(app, workflows.session_router, tags=["workflows"])
    include_api(app, ta3_auth.router, tags=["ta3"])
    include_api(app, workbuddy_auth.router, tags=["workbuddy"])
    include_api(app, trae_auth.router, tags=["trae"])
    include_api(app, kiro_auth.router, tags=["kiro"])
    include_api(app, antigravity_auth.router, tags=["antigravity"])
    include_api(app, collaboration.router, tags=["collaboration"])
    include_api(app, upload.router, tags=["upload"])
    include_api(app, diagnostics.router, tags=["diagnostics"])
    # plan-248-1258 M3.2: 代码符号索引管理（索引库页面）
    include_api(app, symbol_index.router, tags=["symbol-index"])
    # plan-20261009-ui U1: 目录浏览 / 拖入文件夹定位（新建项目弹窗在无系统选择器的调试环境用）
    include_api(app, workspace.router, tags=["utils"])
    app.include_router(ws_router, tags=["websocket"])

    # 健康检查
    @app.get("/api/health", tags=["health"])
    async def health():
        # Electron 用稳定标识区分 ChatCoder 后端与同端口的其它本地服务。
        from app.persistence.database import database_info

        info = database_info()
        # plan-248-1273 M1: 诊断当前实际运行实例，避免 Electron 继续启动旧 exe/旧前端。
        try:
            from app.services import symbol_index_manager

            worker_info = symbol_index_manager.worker_diagnostics()
        except Exception:
            worker_info = {"mode": "legacy-thread", "workers": []}
        return {
            "status": "ok",
            "service": "chatcoder",
            "version": "0.4.0",
            "build_revision": os.environ.get("CHATCODER_BUILD_REVISION", "source"),
            "index_worker_mode": os.environ.get("CHATCODER_INDEX_WORKER_MODE", "process"),
            "pid": os.getpid(),
            "database": info,
            "index_worker": worker_info,
        }

    return app


app = create_app()
