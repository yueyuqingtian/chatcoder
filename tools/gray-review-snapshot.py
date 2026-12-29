"""Fixed Windows cold SQLite proof / legacy backup. No arbitrary path input."""
import ctypes as C
import hashlib
import json
import os
from contextlib import ExitStack, closing
from ctypes import wintypes as W
from pathlib import Path
import subprocess
import sys
import time

ROOT = Path(r"D:\myProject\chatcoder\.pack-chatcoder-gray-snapshot-synthetic-01")
LIB = Path(r"D:\application\anaconda3\Library\bin")
PY = r"D:\application\anaconda3\python.exe"
PROD_SOURCE = Path(r"C:\Users\yueyuqingtian\AppData\Local\chatcoder\chatcoder.db")
PROD_ROOT = Path(r"C:\Users\yueyuqingtian\AppData\Local\ChatCoder-Private-Gray-Snapshot-20261222-01")
PROD_FINAL = PROD_ROOT / "legacy-chatcoder-consistent.db"
PROD_LAYOUT = [(2487939072, 1797840099898064100), (58075552, 1797842209150555400),
               (131072, 1797475287269024400)]
RELEASE_REPORTED = False
MARK = b"CC_SYNTHETIC_COMMITTED_WAL_8373B9FF"
DEADLINE = 0
INVALID = C.c_void_p(-1).value
SHARE_R, SHARE_W, SHARE_D = 1, 2, 4
READ, WRITE = 0x80000000, 0x40000000
OPEN_EXISTING = 3
BK, NO_FOLLOW, NO_RECALL = 0x02000000, 0x00200000, 0x00100000
REPARSE, OFFLINE, DIR = 0x400, 0x1000, 0x10
K = C.WinDLL("kernel32", use_last_error=True)


class Id(C.Structure):
    _fields_ = [("volume", C.c_uint64), ("file", C.c_ubyte * 16)]


class Standard(C.Structure):
    _fields_ = [("alloc", C.c_int64), ("size", C.c_int64), ("links", W.DWORD),
                ("pending", C.c_ubyte), ("directory", C.c_ubyte)]


class Tag(C.Structure):
    _fields_ = [("attributes", W.DWORD), ("tag", W.DWORD)]


def api(name, result, *args):
    f = getattr(K, name)
    f.restype, f.argtypes = result, args
    return f


open_file = api("CreateFileW", W.HANDLE, W.LPCWSTR, W.DWORD, W.DWORD, C.c_void_p,
                W.DWORD, W.DWORD, W.HANDLE)
close = api("CloseHandle", W.BOOL, W.HANDLE)
info = api("GetFileInformationByHandleEx", W.BOOL, W.HANDLE, C.c_int, C.c_void_p, W.DWORD)
get_name = api("GetFinalPathNameByHandleW", W.DWORD, W.HANDLE, W.LPWSTR, W.DWORD, W.DWORD)
read_file = api("ReadFile", W.BOOL, W.HANDLE, C.c_void_p, W.DWORD, C.POINTER(W.DWORD), C.c_void_p)
seek = api("SetFilePointerEx", W.BOOL, W.HANDLE, C.c_int64, C.POINTER(C.c_int64), W.DWORD)
file_type = api("GetFileType", W.DWORD, W.HANDLE)
module = api("GetModuleHandleW", W.HMODULE, W.LPCWSTR)
module_name = api("GetModuleFileNameW", W.DWORD, W.HMODULE, W.LPWSTR, W.DWORD)


class Denied(RuntimeError):
    pass


def require(predicate, code):
    if not predicate:
        raise Denied(code)


def now():
    require(time.monotonic() <= DEADLINE, "timeout")


def fail_api(ok):
    if not ok:
        raise OSError(C.get_last_error(), "win32-call-failed")


def guarded_parts(path):
    require(path == ROOT or ROOT in path.parents, "fixture-scope")
    require(path.is_absolute() and path.drive == "D:" and
            all(c not in ("..", ".") for c in path.parts), "fixture-scope")


def query(h, kind, structure):
    out = structure()
    fail_api(info(h, kind, C.byref(out), C.sizeof(out)))
    return out


def witness(h, path, directory=False):
    now()
    attrs = query(h, 9, Tag)
    st = query(h, 1, Standard)
    file_id = query(h, 18, Id)
    name = C.create_unicode_buffer(1024)
    bound = get_name(h, name, len(name), 0)
    require(file_type(h) == 1 and 0 < bound < len(name), "not-plain-disk")
    require(name.value.casefold() == ("\\\\?\\" + str(path)).casefold() and
            not attrs.attributes & (REPARSE | OFFLINE) and not attrs.tag and
            bool(attrs.attributes & DIR) == bool(st.directory) == directory and
            not st.pending and (directory or st.links == 1) and
            file_id.volume and any(file_id.file), "object-mismatch")
    return file_id.volume, bytes(file_id.file), st.size


def opened(stack, path, access, share, directory=False):
    h = open_file(str(path), access, share, None, OPEN_EXISTING,
                  NO_FOLLOW | NO_RECALL | (BK if directory else 0), None)
    fail_api(h not in (None, INVALID))
    stack.callback(lambda: fail_api(close(h)))
    return h, witness(h, path, directory)


def pins(stack, leaf):
    # Open top-down; actual FILE_LIST_DIRECTORY, not metadata-only access.
    parents = list(reversed(leaf.parents))
    volume = None
    out = []
    for p in parents:
        h, old = opened(stack, p, 0x81, SHARE_R | SHARE_W, True)
        require(volume is None or volume == old[0], "different-volume-component")
        volume = old[0]
        out.append((h, p, old[:2]))
    return volume, out


def sha(h):
    fail_api(seek(h, 0, None, 0))
    buf = C.create_string_buffer(1024 * 1024)
    count = W.DWORD()
    digest = hashlib.sha256()
    while True:
        now()
        fail_api(read_file(h, buf, len(buf), C.byref(count), None))
        if not count.value:
            break
        digest.update(buf.raw[:count.value])
    return digest.hexdigest()


def sidecars(path):
    result = []
    for ext in ("-wal", "-shm", "-journal"):
        p = Path(str(path) + ext)
        try:
            p.lstat()
        except FileNotFoundError:
            result.append(None)
        else:
            result.append(p)
    return result


def db_module():
    # -I -S prevents per-user import customization. Admit the exact loaded D DLL.
    lookup = os.add_dll_directory(str(LIB))
    try:
        import sqlite3
        loaded = module("sqlite3.dll")
        buf = C.create_unicode_buffer(1024)
        require(loaded and 0 < module_name(loaded, buf, len(buf)) < len(buf) and
                Path(buf.value) == LIB / "sqlite3.dll", "unexpected-sqlite-dll")
        require(hasattr(sqlite3.Connection, "setconfig") and
                hasattr(sqlite3, "SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE"), "no-sqlite-close-guard")
        return sqlite3
    finally:
        lookup.close()


SQL = db_module()


def source_uri(path, want_wal):
    return path.as_uri() + ("?mode=ro&readonly_shm=1" if want_wal else "?mode=ro&immutable=1")


def backup(source, final, want_wal, *, production=False):
    global RELEASE_REPORTED
    if production:
        require((source, final, want_wal) == (PROD_SOURCE, PROD_FINAL, True), "production-scope")
        require(PROD_ROOT.is_dir() and not any(PROD_ROOT.iterdir()), "production-target-not-fresh")
    else:
        guarded_parts(source)
        guarded_parts(final)
        require(source.parent.parent == ROOT and final.parent.parent == ROOT and
                source.parent.name.endswith("-src") and final.parent.name.endswith("-dst"),
                "fixture-scope")
    stage = final.with_suffix(".part")
    require(not final.exists() and not stage.exists() and not any(sidecars(stage)),
            "target-exists")
    sc = sidecars(source)
    require(not sc[2], "source-journal-forbidden")
    require(bool(sc[0]) == want_wal and bool(sc[1]) == want_wal, "source-sidecar-incomplete")
    if production:
        require([(p.lstat().st_size, p.lstat().st_mtime_ns) for p in (source, sc[0], sc[1])] ==
                PROD_LAYOUT, "production-metadata-changed")
    with ExitStack() as stack, ExitStack() as origin:
        v, dirs = pins(origin, source)
        tv, target_dirs = pins(stack, final)
        require(v == tv, "unexpected-fixture-volume")
        leases = []
        for p in [source, *(x for x in sc if x)]:
            try:
                h, old = opened(origin, p, READ, SHARE_R)
            except OSError as e:
                raise Denied("source-sharing-denied" if e.errno in (5, 32) or
                             getattr(e, "winerror", None) in (5, 32) else "source-open-error") from None
            require(old[0] == v and old[2] > 0, "empty-or-mismatched-source-object")
            leases.append((p, h, old))
        require(sidecars(source) == sc, "source-sidecar-changed")
        if production:
            require([(old[2], p.lstat().st_mtime_ns) for p, _, old in leases] == PROD_LAYOUT,
                    "production-metadata-changed-under-lease")
        digests = [sha(h) for _, h, _ in leases]
        with stage.open("xb"):
            pass
        sh, st = opened(stack, stage, READ, SHARE_R | SHARE_W | SHARE_D)
        require(st[0] == v, "target-volume")
        ticks = 0

        def progress(status, remaining, total):
            nonlocal ticks
            now()
            ticks += 1

        with closing(SQL.connect(source_uri(source, want_wal), uri=True, timeout=0)) as src:
            src.setconfig(SQL.SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, True)
            with closing(SQL.connect(stage.as_uri() + "?mode=rw", uri=True, timeout=0)) as dst:
                src.backup(dst, pages=256 if production else 16, progress=progress, sleep=0)
                require(dst.execute("PRAGMA journal_mode=DELETE").fetchone() == ("delete",), "target-wal-mode")
        require(ticks and sidecars(source) == sc and not any(sidecars(stage)), "sidecar-drift")
        for (p, h, old), digest in zip(leases, digests):
            require(witness(h, p) == old and sha(h) == digest, "source-drift")
            with ExitStack() as check:
                require(opened(check, p, READ, SHARE_R)[1] == old, "source-current-name-drift")
        for h, path, prior in dirs + target_dirs:
            require(witness(h, path, True)[:2] == prior, "parent-drift")
        require(witness(sh, stage)[:2] == st[:2], "target-drift")
        if production:
            fixed, fixed_id = opened(stack, stage, READ, SHARE_R | SHARE_D)
            require(fixed_id[:2] == st[:2], "target-repin-drift")
            sh = fixed  # Keep the target write-denial lease through independent check and publish.
            origin.close()
            RELEASE_REPORTED = True
            print("SOURCE_LEASE_RELEASED", flush=True)
            print(json.dumps({"source_objects":[{"bytes": old[2], "sha256": digest}
                        for (_, _, old), digest in zip(leases, digests)], "source_sidecars":"wal_shm",
                        "backup_api_steps":ticks, "sqlite":SQL.sqlite_version},
                        separators=(",", ":")), flush=True)
            remaining = DEADLINE - time.monotonic()
            require(remaining >= 2, "verification-deadline")
            op = subprocess.run([PY, "-I", "-S", "-B", __file__, "--verify-production-stage"],
                                creationflags=subprocess.CREATE_NO_WINDOW,
                                timeout=min(90, remaining-1), check=False, capture_output=True, text=True)
            require(op.returncode == 0, "independent-production-target-verification-failed")
            receipt = json.loads(op.stdout)
            require(isinstance(receipt, dict) and receipt.get("quick_check") == "ok" and
                    receipt.get("identity_matches") is True and receipt.get("target_bytes") > 0 and
                    len(receipt.get("target_sha256", "")) == 64 and
                    witness(sh, stage)[2] == receipt["target_bytes"] and
                    sha(sh) == receipt["target_sha256"] and not any(sidecars(stage)),
                    "independent-production-receipt-mismatch")
        stage.rename(final)  # Windows rename to an existing file fails; no replace.
        require(witness(sh, final)[:2] == st[:2] and not any(sidecars(final)), "target-publication-drift")
        if production:
            print(json.dumps({"production_backup":"published", **receipt},
                             separators=(",", ":")), flush=True)
        return ticks


def fixture(source, wal=False):
    source.parent.mkdir(exist_ok=False)
    source.with_name(source.name).parent.parent.joinpath(source.parent.name.removesuffix("-src") + "-dst").mkdir(exist_ok=False)
    with closing(SQL.connect(source)) as c:
        c.execute("CREATE TABLE fixture(a INTEGER PRIMARY KEY,b TEXT)")
        c.execute("INSERT INTO fixture VALUES (1,'baseline')")
        c.commit()
        if wal:
            require(c.execute("PRAGMA journal_mode=WAL").fetchone() == ("wal",), "fixture-wal")
            c.execute("PRAGMA wal_autocheckpoint=0")
            c.setconfig(SQL.SQLITE_DBCONFIG_NO_CKPT_ON_CLOSE, True)
            require(c.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone() == (0, 0, 0),
                    "fixture-baseline-checkpoint")
            c.executemany("INSERT INTO fixture VALUES (?,?)", [(2, MARK.decode()), (3, MARK.decode())])
            c.commit()
    if wal:
        wal_path, shm_path, journal = sidecars(source)
        require(wal_path and shm_path and not journal and MARK not in source.read_bytes() and
                wal_path.stat().st_size > 32 and MARK in wal_path.read_bytes() and
                shm_path.stat().st_size > 0, "fixture-uncheckpointed-wal-not-formed")


def paths(name):
    return ROOT / (name + "-src") / "source-fixture.db", ROOT / (name + "-dst") / "backup-proved.db"


def expect(code, source, dest, wal=False):
    try:
        backup(source, dest, wal)
    except Denied as e:
        require(str(e) == code and not dest.with_suffix(".part").exists(), "unexpected-negative")
    else:
        raise Denied("unexpected-acceptance")


def independent(name):
    _, dest = paths(name)
    with ExitStack() as stack:
        h, st = opened(stack, dest, READ, SHARE_R)
        require(not any(sidecars(dest)), "verifier-sidecars")
        with closing(SQL.connect(dest.as_uri() + "?mode=ro&immutable=1", uri=True, timeout=0)) as d:
            require(d.execute("PRAGMA quick_check").fetchmany(2) == [("ok",)], "target-integrity")
            results = d.execute("SELECT a,b FROM fixture ORDER BY a").fetchall()
        expected = [(1, "baseline")] if name == "clean" else [(1, "baseline"), (2, MARK.decode()), (3, MARK.decode())]
        require(results == expected and witness(h, dest) == st, "target-sentinel-or-identity")
        print(json.dumps({"check":name, "quick_check":"ok", "synthetic_rows":len(results),
                          "target_sha256":sha(h), "target_bytes":st[2]}, separators=(",", ":")))


def run():
    require(ROOT.is_dir() and list(ROOT.iterdir()) == [], "fixture-root-not-fresh")
    x, y = paths("writer")
    fixture(x)
    with ExitStack() as busy:
        opened(busy, x, WRITE, SHARE_R | SHARE_W | SHARE_D)
        expect("source-sharing-denied", x, y)
    x, y = paths("journal")
    fixture(x)
    Path(str(x) + "-journal").write_bytes(b"synthetic rejected rollback sidecar")
    expect("source-journal-forbidden", x, y)
    x, y = paths("partial")
    fixture(x)
    Path(str(x) + "-wal").write_bytes(b"synthetic incomplete sidecar")
    expect("source-sidecar-incomplete", x, y, True)
    x, y = paths("existing")
    fixture(x)
    y.write_bytes(b"unchanged synthetic target")
    expect("target-exists", x, y)
    require(y.read_bytes() == b"unchanged synthetic target", "existing-target-was-modified")
    print(json.dumps({"negative":"passed", "writer_refusal":1, "journal_refusal":1,
                      "incomplete_wal_refusal":1, "existing_target_refusal":1}, separators=(",", ":")), flush=True)
    for name in ("clean", "wal"):
        x, y = paths(name)
        fixture(x, name == "wal")
        ticks = backup(x, y, name == "wal")
        op = subprocess.run([PY, "-I", "-S", __file__, "--verify-" + name],
                            creationflags=subprocess.CREATE_NO_WINDOW, timeout=25,
                            check=False, capture_output=True, text=True)
        require(op.returncode == 0, "independent-" + name + "-verification-failed")
        print(op.stdout.strip())
        print(json.dumps({"lane":name, "backup_api_steps":ticks,
                          "pinned_source_objects":3 if name == "wal" else 1,
                          "source_sha_unchanged":True, "sqlite":SQL.sqlite_version}, separators=(",", ":")), flush=True)
    print("SYNTHETIC_COLD_WAL_AND_CLEAN_PASS", flush=True)


def verify_production_stage():
    stage = PROD_FINAL.with_suffix(".part")
    require(not PROD_FINAL.exists() and not any(sidecars(stage)), "stage-not-standalone")
    with ExitStack() as stack:
        tv, _ = pins(stack, stage)
        h, old = opened(stack, stage, READ, SHARE_R | SHARE_W | SHARE_D)
        require(tv == old[0] and old[2] > 0, "stage-volume")
        before = sha(h)
        with closing(SQL.connect(stage.as_uri() + "?mode=ro&immutable=1", uri=True, timeout=0)) as d:
            require(d.execute("PRAGMA quick_check").fetchmany(2) == [("ok",)], "production-target-integrity")
            user_version = d.execute("PRAGMA user_version").fetchone()[0]
            table_count = sum(row[2] == "table" and not row[1].startswith("sqlite_")
                              for row in d.execute("PRAGMA table_list"))
        require(witness(h, stage) == old and sha(h) == before and not any(sidecars(stage)),
                "stage-identity-or-bytes")
        print(json.dumps({"quick_check":"ok", "identity_matches":True, "target_bytes":old[2],
                          "target_sha256":before, "user_version":user_version, "table_count":table_count},
                         separators=(",", ":")), flush=True)


if __name__ == "__main__":
    prod = sys.argv[1:] == ["--production-confirmed-cold-wal"]
    verify_prod = sys.argv[1:] == ["--verify-production-stage"]
    DEADLINE = time.monotonic() + (174 if prod else 75)
    try:
        if sys.argv[1:] == ["--synthetic"]:
            run()
        elif sys.argv[1:] in (["--verify-clean"], ["--verify-wal"]):
            independent(sys.argv[1].removeprefix("--verify-"))
        elif prod:
            try:
                backup(PROD_SOURCE, PROD_FINAL, True, production=True)
            finally:
                if not RELEASE_REPORTED:
                    print("SOURCE_LEASE_RELEASE_UNCONFIRMED", flush=True)
        elif verify_prod:
            verify_production_stage()
        else:
            raise Denied("no-default-or-path-argument")
    except Denied as error:
        print("HOLD cold snapshot: " + str(error), file=sys.stderr)
        raise SystemExit(1)
    except (OSError, SQL.Error, subprocess.SubprocessError, ValueError, TypeError) as error:
        code = (getattr(error, "winerror", None) or getattr(error, "errno", None)
                or getattr(error, "sqlite_errorcode", None) or 0)
        print(f"HOLD cold snapshot: {type(error).__name__} code={code}", file=sys.stderr)
        raise SystemExit(1)
