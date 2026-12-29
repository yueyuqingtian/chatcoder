"""Write only a fully checked batch, preserving unrelated Git work and the previous index."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import hashlib
import json
import os
import shutil
import stat
import tempfile
from threading import BoundedSemaphore

from app.services.merge_receipts import (
    Batch, Conflict, Item, MAX_BATCH, MAX_FILE, Recovery, check_target, checked, git, heads, normalized, ordinary, plain, read, sha, stamp,
)


_writers = BoundedSemaphore(1)


@dataclass
class Edit:
    item: Item
    result: bytes | None
    original: bytes | None
    moved: bool = False
    installed: os.stat_result | None = None


def verify_side(root: Path, item: Item, *, source: bool) -> bytes | None:
    raw, mode = read(root, item.name)
    if (sha(raw) != (item.source if source else item.old)
            or (not source and mode != item.mode)):
        raise Conflict("文件在预览后发生变化，请重新预览")
    return raw


def prepare(batch: Batch, files: list[dict], *, automatic_only: bool) -> list[Edit]:
    from app.services.worktree_service import _has_conflict_markers
    if not isinstance(files, list) or len(files) != len(batch.items):
        raise Conflict("请完整提交本次预览，不可漏掉文件")
    edits = []
    total = 0
    seen = set()
    by_name = {item.name: item for item in batch.items}
    for entry in files:
        if not isinstance(entry, dict) or set(entry) - {"path", "content", "deleted", "allow_empty"}:
            raise Conflict("未知合并项或字段")
        name = checked(entry.get("path"))
        item = by_name.get(name)
        if item is None or name in seen:
            raise Conflict("重复文件或文件不在本次预览中")
        seen.add(name)
        if type(entry.get("deleted", False)) is not bool or type(entry.get("allow_empty", False)) is not bool:
            raise Conflict("请使用明确的删除或清空标志")
        deleted = entry.get("deleted", False)
        if deleted != (item.status == "deleted"):
            raise Conflict("删除意图与预览不符")
        if deleted:
            if "content" in entry or "allow_empty" in entry:
                raise Conflict("删除操作不可带有文件内容")
            result = None
        else:
            text = entry.get("content")
            if not isinstance(text, str) or "\0" in text or _has_conflict_markers(text):
                raise Conflict(f"文件 {name} 仍有未解决的冲突标记或不是文本")
            if not text and not item.empty and not entry.get("allow_empty"):
                raise Conflict("清空文件内容须单独确认")
            result = text.encode("utf8")
            if automatic_only and normalized(result) != item.automatic:
                raise Conflict("没有预览标识时不能应用手工改动")
        verify_side(batch.ctx.source, item, source=True)
        old = verify_side(batch.ctx.target, item, source=False)
        if result is not None and old is not None and b"\r\n" in old:
            result = result.replace(b"\r\n", b"\n").replace(b"\n", b"\r\n")
        total += len(result or b"")
        if len(result or b"") > MAX_FILE or total > MAX_BATCH:
            raise Conflict("合并写入超过大小上限")
        if result != old:
            edits.append(Edit(item, result, old))
    return edits


def no_clobber(source: Path, target: Path) -> os.stat_result:
    # NTFS / POSIX: link is exclusive. Never replace a concurrently-created path.
    st = source.stat()
    if os.name == "nt":
        source.rename(target)  # Win32 refuses to rename onto any existing target.
    else:
        os.link(source, target)
        source.unlink()
    return st


def install(root: Path, tmp: Path, n: int, edit: Edit, made: list[Path]) -> None:
    target = root / edit.item.name
    for parent in reversed(target.parents):
        if not parent.is_relative_to(root) or parent == root:
            continue
        if not os.path.lexists(parent):
            parent.mkdir()
            made.append(parent)
        if not plain(parent.lstat(), directory=True):
            raise Conflict("工作目录发生变化")
    verify_side(root, edit.item, source=False)
    if edit.original is not None:
        backup = tmp / f"before-{n}"
        target.rename(backup)
        edit.moved = True
        if read(tmp, backup.name)[0] != edit.original:
            raise Conflict("写入前文件已变化")
    if edit.result is not None:
        source = tmp / f"after-{n}"
        if os.name == "nt":
            edit.installed = no_clobber(source, target)
        else:
            st = source.stat()
            os.link(source, target)
            edit.installed = st
            source.unlink()


def undo(root: Path, tmp: Path, edits: list[Edit], made: list[Path]) -> bool:
    clean = True
    for n, edit in reversed(list(enumerate(edits))):
        if not edit.moved and edit.installed is None:
            continue
        try:
            target = root / edit.item.name
            ordinary(target.parent)
            if edit.installed is not None:
                # Finish a failed private link cleanup before checking the public inode.
                source = tmp / f"after-{n}"
                if (os.path.lexists(source) and os.path.samestat(edit.installed, source.lstat())):
                    source.unlink()
                # Do not overwrite a concurrent editor, even on the failure path.
                if (not os.path.samestat(edit.installed, target.lstat())
                        or read(root, edit.item.name)[0] != edit.result):
                    clean = False
                    continue
                captured = tmp / f"undo-{n}"
                target.rename(captured)
                if (not os.path.samestat(edit.installed, captured.lstat())
                        or read(tmp, captured.name)[0] != edit.result):
                    no_clobber(captured, target)
                    clean = False
                    continue
            if edit.moved:
                no_clobber(tmp / f"before-{n}", target)
        except (OSError, ValueError, RuntimeError):
            clean = False
    for path in reversed(made):
        try:
            ordinary(path)
            path.rmdir()  # Only directories created here, and only while still empty.
        except (OSError, ValueError, RuntimeError):
            clean = False
    return clean


def recheck(batch: Batch, edits: list[Edit], tmp: Path) -> None:
    if heads(batch.ctx) != batch.snapshot:
        raise Conflict("来源或目标提交已变化")
    changed = {e.item.name: e for e in edits}
    for item in batch.items:
        verify_side(batch.ctx.source, item, source=True)
        if item.name not in changed:
            verify_side(batch.ctx.target, item, source=False)
        elif read(batch.ctx.target, item.name)[0] != changed[item.name].result:
            raise Conflict("文件刚刚被其他程序改动")
    for n, edit in enumerate(edits):
        if edit.moved and read(tmp, f"before-{n}")[0] != edit.original:
            raise Conflict("原文件刚刚被其他程序改动")


def frozen_index(root: Path, lock: Path, temp: Path, edits: list[Edit], parent: str) -> tuple[Path, bytes]:
    """Copy just this batch's checked index entries onto the expected parent, never its other stages."""
    names = {e.item.name: e for e in edits}
    rows = git(root, "ls-files", "--stage", "-z", "--", *names, index=lock)
    entries = []
    objects = []
    copied = set()
    for raw in rows.split(b"\0"):
        if not raw:
            continue
        info, path = raw.split(b"\t", 1)
        mode, oid, stage = info.split()
        name = path.decode("utf8")
        if (mode not in (b"100644", b"100755") or stage != b"0" or name in copied
                or name not in names or names[name].result is None):
            raise Conflict("暂存路径或类型不符合预览")
        copied.add(name)
        entries.append(raw + b"\0")
        objects.append((oid, names[name].result))
    for name, edit in names.items():
        if edit.result is None:
            entries.append(b"0 " + b"0" * len(parent) + b"\t" + name.encode() + b"\0")
        elif name not in copied:
            raise Conflict("缺少暂存的合并结果")
    if objects:
        # Validate the staged bytes, not a new working-tree read in 'git commit --only'.
        blob = git(root, "cat-file", "--batch", data=b"".join(oid + b"\n" for oid, _ in objects))
        pos = 0
        for oid, expected in objects:
            end = blob.index(b"\n", pos)
            actual, kind, count = blob[pos:end].split()
            pos = end + 1
            data = blob[pos:pos + int(count)]
            if (actual != oid or kind != b"blob" or len(data) != int(count)
                    or data not in (expected, expected.replace(b"\r\n", b"\n"))):
                raise Conflict("暂存的内容与已确认结果不符")
            pos += len(data) + 1
    selected = temp / "commit-index"
    git(root, "read-tree", parent, index=selected)
    git(root, "update-index", "-z", "--index-info", data=b"".join(entries), index=selected)
    return selected, git(root, "write-tree", index=selected).strip()


def index_hash(index: Path) -> bytes:
    with index.open("rb") as f:
        return hashlib.file_digest(f, "sha256").digest()


def manifest(batch: Batch, tmp: Path, edits: list[Edit], stage: str) -> None:
    info = {"version": 1, "stage": stage, "target": batch.ctx.ours, "prior": batch.snapshot[0].oid,
            "paths": [{"name": e.item.name, "file": f"before-{n}", "mode": e.item.mode,
                       "before": e.item.old.hex() if e.item.old else None,
                       "after": sha(e.result).hex() if e.result is not None else None}
                      for n, e in enumerate(edits)]}
    new = tmp / "manifest.next"
    with new.open("xb") as f:
        f.write(json.dumps(info, ensure_ascii=False, indent=2).encode())
        f.flush()
        os.fsync(f.fileno())
    os.replace(new, tmp / "manifest.json")


def index_unchanged(index: Path, previous: os.stat_result, digest: bytes) -> bool:
    current = index.lstat()
    return (os.path.samestat(previous, current) and current.st_size == previous.st_size
            and current.st_mtime_ns == previous.st_mtime_ns and index_hash(index) == digest)


def locked_commit(batch: Batch, edits: list[Edit], message: str, tmp: Path) -> None:
    root = batch.ctx.target
    private = batch.snapshot[0].private
    index = private / "index"
    lock = private / "index.lock"
    made: list[Path] = []
    publish_started = committed = False
    owner = None
    staged = tmp / "stage-index"
    preserve = uncertain = False
    try:
        previous = index.lstat()
        if not plain(previous, directory=False) or previous.st_size > 64 * 1024 * 1024:
            raise Conflict("索引类型或大小不受支持")
        with lock.open("xb") as marker:
            owner = os.fstat(marker.fileno())
            marker.write(("ChatCoder merge: " + tmp.name + "\n").encode())
            marker.flush()
            os.fsync(marker.fileno())
        with staged.open("xb") as out, index.open("rb") as original:
            shutil.copyfileobj(original, out)
        staged.chmod(stat.S_IMODE(previous.st_mode))
        checksum = index_hash(staged)
        if stamp(batch.ctx) != (batch.snapshot, batch.states):
            raise Conflict("工作区已变化，请重新预览")
        names = [e.item.name for e in edits]
        check_target(batch.ctx, names)
        manifest(batch, tmp, edits, "install")
        for n, edit in enumerate(edits):
            install(root, tmp, n, edit, made)
        recheck(batch, edits, tmp)
        git(root, "add", "--", *names, index=staged)
        parent = batch.snapshot[0].oid
        selected, tree = frozen_index(root, staged, tmp, edits, parent)
        recheck(batch, edits, tmp)
        if not os.path.samestat(owner, lock.lstat()) or not index_unchanged(index, previous, checksum):
            raise Conflict("当前索引已被替换")
        manifest(batch, tmp, edits, "commit")
        publish_started = True
        git(root, "-c", "user.name=chatcoder", "-c", "user.email=chatcoder@local",
            "commit", "-m", message, index=selected)
        committed = True
        manifest(batch, tmp, edits, "verify")
        receipt = git(root, "rev-parse", "HEAD^", "HEAD^{tree}").splitlines()
        if (receipt != [parent.encode(), tree] or not os.path.samestat(owner, lock.lstat())
                or not index_unchanged(index, previous, checksum)):
            raise Conflict("提交期间分支或索引有变化")
        os.replace(staged, index)
    except BaseException as error:
        # Never blindly reset a ref or restore into a branch changed by someone else.
        uncertain = committed
        if publish_started and not committed:
            try:
                uncertain = heads(batch.ctx)[0] != batch.snapshot[0]
            except (OSError, ValueError, RuntimeError):
                uncertain = True
        if uncertain:
            preserve = True
            raise Recovery(f"分支提交状态待核对，已保留索引锁和 {tmp.name} 原件；请勿重复应用", uncertain=True) from error
        if not undo(root, tmp, edits, made):
            preserve = True
            raise Recovery(f"检测到并发编辑或文件被占用。未强制覆盖，原件保存在 Git 目录 {tmp.name}；请勿重复应用") from error
        raise
    finally:
        if owner is not None and not uncertain:
            try:
                if os.path.lexists(lock) and os.path.samestat(owner, lock.lstat()):
                    lock.unlink()
            except OSError as e:
                raise Recovery(f"索引锁清理待核对，已保留 Git 目录 {tmp.name}；请勿重复应用",
                               uncertain=committed) from e
        if not preserve:
            shutil.rmtree(tmp, ignore_errors=True)


def apply(batch: Batch, files: list[dict], message: str, *, automatic_only: bool) -> dict:
    if not _writers.acquire(blocking=False):
        raise Conflict("其他合并正在提交，请刷新后重试")
    try:
        ordinary(batch.ctx.target)
        ordinary(batch.ctx.source)
        edits = prepare(batch, files, automatic_only=automatic_only)
        if not edits:
            return {"ok": True, "committed": False, "written": []}
        private = batch.snapshot[0].private
        if private.stat().st_dev != batch.ctx.target.stat().st_dev:
            raise Conflict("不能跨卷事务写入工作树")
        tmp = Path(tempfile.mkdtemp(prefix="chatcoder-merge-", dir=private))
        try:
            for n, edit in enumerate(edits):
                if edit.result is None:
                    continue
                candidate = tmp / f"after-{n}"
                with candidate.open("xb") as f:
                    f.write(edit.result)
                    f.flush()
                    os.fsync(f.fileno())
                if edit.item.mode:
                    candidate.chmod(stat.S_IMODE(edit.item.mode))
        except BaseException:
            shutil.rmtree(tmp, ignore_errors=True)
            raise
        locked_commit(batch, edits, message, tmp)
        return {"ok": True, "committed": True, "written": [e.item.name for e in edits]}
    except Conflict:
        raise
    except (OSError, UnicodeError, RuntimeError, ValueError) as e:
        raise Conflict("无法完整应用合并，请检查文件占用、仓库状态与访问权限后重新预览") from e
    finally:
        _writers.release()
