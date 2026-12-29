"""Git 子进程边界、进度和可取消同步登记。所有调用继续走相同非交互规则。"""
from __future__ import annotations

import asyncio
import logging
import os
import re
import subprocess
import sys
from typing import Awaitable, Callable

from app.core.config import settings

logger = logging.getLogger("app.services.git_service")

LOCAL_TIMEOUT = 30
NETWORK_TIMEOUT = 180
# plan-522-2209：连接阶段短超时——只探一次 ls-remote，失败就立刻报错，
# 不必等满 NETWORK_TIMEOUT 才把「连不上」告诉用户。
CONNECT_TIMEOUT = 20
MAX_DIFF_BYTES = 400_000
MAX_NEW_FILE_BYTES = 256_000
_UNMERGED = {"DD", "AU", "UD", "UA", "DU", "AA", "UU"}


class GitError(Exception):
    """可直接展示给用户的错误（已是中文或 git 原文）。"""


ProgressCb = Callable[[str], Awaitable[None]]

# 模块级活跃同步进程表：支持前端点击「取消」时主动 kill 挂起的 git 网络子进程，避免残留锁住 index.lock
_ACTIVE_SYNC_PROCS: dict[str, asyncio.subprocess.Process] = {}
_ACTIVE_SYNC_OPS: set[str] = set()
_CANCELLED_SYNC_OPS: set[str] = set()

# plan-522-2209：网络类 git 命令的 SSL 后端。
#
# 根因：Windows 上 git 默认用 schannel，经本机 HTTP 代理（127.0.0.1:7897）访问 GitHub 会在
# TLS 握手阶段挂死——同一仓库 git pull 实测 357.7 秒才退出，加 `-c http.sslBackend=openssl`
# 后 ls-remote 秒回。这里按配置给联网命令显式指定后端；本地命令不插入，避免无谓改变行为。
_PROXY_ENV = ("HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy")
# git 配置里 http.proxy 的探测结果缓存：进程生命周期内极少变动，不必每次联网都跑一遍
_git_http_proxy: bool | None = None


def _git_config_has_proxy() -> bool:
    """git 配置里是否已有 http.proxy（有代理但没设环境变量时，这是「要走代理」的唯一线索）。"""
    global _git_http_proxy
    if _git_http_proxy is None:
        try:
            r = subprocess.run(["git", "config", "--get", "http.proxy"],
                               capture_output=True, timeout=5, text=True)
            _git_http_proxy = r.returncode == 0 and bool(r.stdout.strip())
        except (OSError, subprocess.SubprocessError):
            _git_http_proxy = False
    return _git_http_proxy


async def _ssl_backend() -> str | None:
    """按配置决定 `-c http.sslBackend` 的取值；None 表示不插入（走 git 默认）。

    plan-522-2209：auto = 「Windows 且检测到代理」时用 openssl，其余平台/场景用 git 默认。
    除环境变量外，项目自身的 http_proxy 配置与 git 的 http.proxy 同样算作「要走代理」——
    桌面版常常只在设置中心填了代理，环境变量里并没有。
    """
    raw = (settings.git_ssl_backend or "auto").strip().lower()
    if raw in ("default", "none", "off", "0"):
        return None
    if raw in ("schannel", "openssl"):
        return raw
    # auto（含无法识别的取值，按 auto 处理）
    if sys.platform != "win32":
        return None
    if any(os.environ.get(k) for k in _PROXY_ENV) or (settings.http_proxy or "").strip():
        return "openssl"
    if await asyncio.to_thread(_git_config_has_proxy):
        return "openssl"
    return None


async def _kill(proc: asyncio.subprocess.Process | None) -> None:
    """结束子进程：超时后必须杀掉，否则卡住的 git 会常驻并持有 index.lock，阻塞之后所有操作。"""
    if proc is None or proc.returncode is not None:
        return
    try:
        proc.kill()
        await proc.wait()
    except ProcessLookupError:
        pass


async def _emit_progress(cb: ProgressCb, raw: bytes) -> None:
    text = raw.decode("utf-8", errors="replace").strip()
    if not text:
        return
    try:
        await cb(text)
    except Exception:  # 进度回调失败不能打断 git 本身
        logger.debug("[git] 进度回调异常", exc_info=True)


async def _pump(proc: asyncio.subprocess.Process, stdin: bytes | None, on_progress: ProgressCb) -> tuple[bytes, bytes]:
    """流式版本：stdout 分块读完、stderr 逐行回调，最后等进程退出（communicate 做不到这件事）。

    返回的 stderr 仍是原始字节（与 communicate 的行为一致，不改变错误文案）；
    \r 只是额外拆出进度行喂给回调。
    """
    out_chunks: list[bytes] = []
    err_chunks: list[bytes] = []
    progress = b""

    async def feed_stdin() -> None:
        if proc.stdin is None:
            return
        try:
            if stdin:
                proc.stdin.write(stdin)
                await proc.stdin.drain()
            proc.stdin.close()
        except (BrokenPipeError, ConnectionResetError):
            pass

    async def read_stdout() -> None:
        while True:
            chunk = await proc.stdout.read(65536)
            if not chunk:
                return
            out_chunks.append(chunk)

    async def read_stderr() -> None:
        nonlocal progress
        while True:
            chunk = await proc.stderr.read(4096)
            if not chunk:
                break
            err_chunks.append(chunk)
            # git 的进度行用 \r 原地覆盖，按 \n 分行会把整段进度攒到最后才吐出
            progress += chunk.replace(b"\r", b"\n")
            *lines, progress = progress.split(b"\n")
            for line in lines:
                await _emit_progress(on_progress, line)
        if progress:
            await _emit_progress(on_progress, progress)
            progress = b""

    await asyncio.gather(feed_stdin(), read_stdout(), read_stderr())
    await proc.wait()
    return b"".join(out_chunks), b"".join(err_chunks)


def _command_base() -> tuple[list[str], dict[str, str]]:
    """同一非交互进程前缀；每次调用返回独立列表和环境。"""
    env = dict(os.environ)
    env.update({
        "GIT_TERMINAL_PROMPT": "0",
        "GCM_INTERACTIVE": "never",
        "GIT_EDITOR": "true",
        "GIT_PAGER": "cat",
        "LC_ALL": "C.UTF-8",
    })
    cmd = ["git", "-c", "core.quotepath=off", "-c", "color.ui=never", "--no-pager"]
    return cmd, env


async def _run(
    cwd: str, *args: str, timeout: int = LOCAL_TIMEOUT, stdin: bytes | None = None,
    network: bool = False, on_progress: ProgressCb | None = None,
    proc_key: str | None = None,
) -> tuple[int, str, str]:
    """执行 git 命令。

    plan-522-2209：network=True 时（fetch / pull / push / ls-remote / clone）按配置在 `git` 与
    子命令之间插入 `-c http.sslBackend=<backend>`；传 on_progress 时改为流式读取，
    逐行回调 stderr，调用方能拿到「Receiving objects: 45%」这类进度。
    proc_key 非空时登记到 _ACTIVE_SYNC_PROCS，便于 cancel_sync 主动终止。
    """
    if proc_key and proc_key in _CANCELLED_SYNC_OPS:
        raise GitError("已取消同步操作")
    cmd, env = _command_base()
    if network:
        backend = await _ssl_backend()
        if backend:
            cmd += ["-c", f"http.sslBackend={backend}"]
    if proc_key and proc_key in _CANCELLED_SYNC_OPS:
        raise GitError("已取消同步操作")
    cmd += list(args)
    proc = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *cmd, cwd=cwd, env=env,
            stdin=asyncio.subprocess.PIPE if stdin is not None else asyncio.subprocess.DEVNULL,
            stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.PIPE,
        )
        if proc_key:
            _ACTIVE_SYNC_PROCS[proc_key] = proc
            if proc_key in _CANCELLED_SYNC_OPS:
                await _kill(proc)
                raise GitError("已取消同步操作")
        if on_progress is None:
            out, err = await asyncio.wait_for(proc.communicate(stdin), timeout=timeout)
        else:
            out, err = await asyncio.wait_for(_pump(proc, stdin, on_progress), timeout=timeout)
    except asyncio.CancelledError:
        await _kill(proc)
        raise
    except asyncio.TimeoutError:
        await _kill(proc)
        if proc_key and proc_key in _CANCELLED_SYNC_OPS:
            raise GitError("已取消同步操作") from None
        raise GitError(f"git 命令超时（>{timeout}s），可能是网络或凭据问题") from None
    except FileNotFoundError:
        raise GitError("系统未安装 git，请先安装后再使用 Git 功能") from None
    except OSError as e:
        raise GitError(f"git 执行失败：{e}") from None
    finally:
        if proc_key:
            _ACTIVE_SYNC_PROCS.pop(proc_key, None)
            if proc_key not in _ACTIVE_SYNC_OPS:
                _CANCELLED_SYNC_OPS.discard(proc_key)
    if proc_key and proc_key in _CANCELLED_SYNC_OPS and (proc.returncode or 0) != 0:
        raise GitError("已取消同步操作")
    return proc.returncode or 0, out.decode("utf-8", errors="replace"), err.decode("utf-8", errors="replace")


async def _must(
    cwd: str, *args: str, timeout: int = LOCAL_TIMEOUT, stdin: bytes | None = None,
    network: bool = False, on_progress: ProgressCb | None = None,
    proc_key: str | None = None,
) -> str:
    rc, out, err = await _run(cwd, *args, timeout=timeout, stdin=stdin, network=network,
                              on_progress=on_progress, proc_key=proc_key)
    if rc != 0:
        raise GitError((err or out).strip() or f"git {args[0]} 失败（退出码 {rc}）")
    return out


def _safe_rel(path: str) -> str:
    """仓库内相对路径校验：拒绝空串、绝对路径、盘符与上级引用。"""
    norm = path.replace("\\", "/").strip()
    if not norm or norm.startswith("/") or re.match(r"^[A-Za-z]:", norm) or ".." in norm.split("/"):
        raise GitError(f"非法路径：{path}")
    return norm


def _safe_paths(paths: list[str]) -> list[str]:
    if not paths:
        raise GitError("请先选择文件")
    return [_safe_rel(p) for p in paths]
