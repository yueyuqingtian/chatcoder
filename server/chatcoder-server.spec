# -*- mode: python ; coding: utf-8 -*-
"""PyInstaller 打包配置：chatcoder-server 单目录模式(onedir)。

构建产物：dist/chatcoder-server/chatcoder-server.exe
Electron 主进程通过 spawn 拉起该 exe,监听 127.0.0.1:8000。
"""
import os
import sys
from pathlib import Path

block_cipher = None

SERVER_DIR = Path(SPECPATH).resolve()

# 安全说明：server/.env 含真实 API Key / 内部网关地址，禁止打包进产物
# （隐私红线：.env 已在 .gitignore 中，也不得进入 dist/ 安装包）
# 打包产物运行时 pydantic-settings 自动从环境变量 / 工作目录 .env 读取配置，
# 未配置默认模型时用户在应用设置中添加 BYOK 模型即可。
datas = [
    # plan-20261216-native-qa：示例配置也不属于运行资源，避免额外目录误入打包链。
    # plan-282-1441（#6）：内置插件目录。plugin_service 按
    # `Path(__file__).parent.parent / "data" / "plugin_catalog.json"` 读取，
    # 不打进产物则打包版的市场页会空空如也（源码运行正常、打包后失效）。
    (str(SERVER_DIR / "app" / "data"), "app/data"),
    # plan-693-2868（P2）：内置技能正文目录。seed 按
    # `Path(__file__).parent.parent / "resources" / "skills"` 读取，打包态回落到
    # `_MEIPASS/app/resources/skills`；不打进产物则缺文件只记一条 warning 后跳过，
    # 打包版会静默少掉「微应用创建」技能（源码运行正常）。
    (str(SERVER_DIR / "app" / "resources"), "app/resources"),
]

# 内置 Chromium 浏览器二进制（约 430MB）：让浏览器工具开箱可用，用户无需手动执行
# playwright install chromium。由 server/prepare-playwright-browsers.ps1 生成到
# server/vendor/ms-playwright，运行时 app/core/browser_env.py 把
# PLAYWRIGHT_BROWSERS_PATH 指向产物内的 _internal/ms-playwright。
# 目录缺失时不阻塞构建（产物退回"用户需自行安装浏览器"的旧行为），
# 但正式发布走 build-release.ps1，那里有硬性守门。
_BROWSERS_STAGING = SERVER_DIR / "vendor" / "ms-playwright"
if _BROWSERS_STAGING.is_dir():
    # 仅分发浏览器本体；.links 是安装机的本地绑定元数据，不能随包转移。
    for entry in sorted(_BROWSERS_STAGING.iterdir()):
        if entry.name != ".links":
            dest = f"ms-playwright/{entry.name}" if entry.is_dir() else "ms-playwright"
            datas.append((str(entry), dest))
else:
    print(
        "[chatcoder-server.spec] 警告: 未找到 %s，产物将不含内置浏览器；"
        "请先运行 server/prepare-playwright-browsers.ps1" % _BROWSERS_STAGING
    )

# 内置桌面操控内核（C# 单文件 exe，约 60KB）：让「电脑操控」工具开箱可用。
# 由 tools/desktop-core/build.ps1 编译（用系统自带 csc.exe，无需 .NET SDK），
# 产物统一落到 server/vendor/desktop-core/，运行时 app/core/desktop_env.py 从
# _internal/desktop-core/desktop-core.exe 定位。
# 与 ms-playwright 同样采取「缺失不阻塞构建」，但正式发布走 build-release.ps1，那里有硬性守门。
_DESKTOP_STAGING = SERVER_DIR / "vendor" / "desktop-core"
if _DESKTOP_STAGING.is_dir():
    datas.append((str(_DESKTOP_STAGING), "desktop-core"))
else:
    print(
        "[chatcoder-server.spec] 警告: 未找到 %s，产物将不含桌面操控内核；"
        "请先运行 tools/desktop-core/build.ps1 -OutDir ..\\..\\server\\vendor\\desktop-core"
        % _DESKTOP_STAGING
    )

# 内置 ripgrep（增强搜索的快路径，约 5MB）：由 server/prepare-ripgrep.ps1 复制到 server/vendor/ripgrep，
# 运行时 app/core/ripgrep_env.py 从 _internal/ripgrep/rg.exe 定位；缺失时回退系统 PATH，再不行回退纯 Python 搜索。
_RIPGREP_STAGING = SERVER_DIR / "vendor" / "ripgrep"
if _RIPGREP_STAGING.is_dir():
    datas.append((str(_RIPGREP_STAGING), "ripgrep"))
else:
    print(
        "[chatcoder-server.spec] 警告: 未找到 %s，产物将不含 ripgrep（增强搜索回退系统 PATH / 纯 Python）；"
        "可运行 server/prepare-ripgrep.ps1" % _RIPGREP_STAGING
    )

hiddenimports = [
    "xlrd",
    "openpyxl",
    "sqlite3",
    "uvicorn.logging",
    "uvicorn.loops",
    "uvicorn.loops.auto",
    "uvicorn.protocols",
    "uvicorn.protocols.http",
    "uvicorn.protocols.http.auto",
    "uvicorn.protocols.websockets",
    "uvicorn.protocols.websockets.auto",
    "uvicorn.lifespan",
    "uvicorn.lifespan.on",
    "aiosqlite",
    "sqlalchemy.dialects.sqlite",
    "sqlalchemy.dialects.sqlite.aiosqlite",
    "asyncpg",
    "passlib.handlers.bcrypt",
    "jose",
    "orjson",
    "h11",
    "uvicorn.protocols.http.h11_impl",
    "websockets",
    "email_validator",
    "multipart",
    "python_multipart",
    # plan-219: 浏览器自动化——playwright 延迟导入于 tools/browser.py，需显式声明；
    # driver 数据(node 子进程+JS)由 pyinstaller-hooks-contrib 的 playwright hook 收集
    "playwright",
    "playwright.async_api",
    # plan-282-1441（#7/#8）：内置 MCP 服务——开发态以 `python -m app.mcp_servers.<name>`
    # 拉起（动态 import，PyInstaller 静态分析看不到）；打包态由 run_server 的
    # `--mcp-server <name>` 分流运行。两者都必须显式声明，否则打包版内置 MCP 起不来。
    "app.mcp_servers",
    "app.mcp_servers.base",
    "app.mcp_servers.database",
    "app.mcp_servers.debugger",
    "app.mcp_servers.db_drivers",
    "app.mcp_servers.debug_client",
]

a = Analysis(
    [str(SERVER_DIR / "run_server.py")],
    pathex=[str(SERVER_DIR)],
    binaries=[],
    datas=datas,
    hiddenimports=hiddenimports,
    hookspath=[],
    hooksconfig={},
    runtime_hooks=[],
    excludes=[
        "tkinter", "matplotlib", "PyQt5", "PyQt6", "PySide2", "PySide6",
        "IPython", "notebook", "pytest", "ruff", "mypy",
    ],
    win_no_prefer_redirects=False,
    win_private_assemblies=False,
    cipher=block_cipher,
    noarchive=False,
)

pyz = PYZ(a.pure, a.zipped_data, cipher=block_cipher)

exe = EXE(
    pyz,
    a.scripts,
    [],
    exclude_binaries=True,
    name="chatcoder-server",
    debug=False,
    bootloader_ignore_signals=False,
    strip=False,
    upx=False,
    console=True,
    disable_windowed_traceback=False,
    target_arch=None,
    codesign_identity=None,
    entitlements_file=None,
)

coll = COLLECT(
    exe,
    a.binaries,
    a.zipfiles,
    a.datas,
    strip=False,
    upx=False,
    upx_exclude=[],
    name="chatcoder-server",
)
