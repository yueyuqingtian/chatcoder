"""Exact private legacy projection; --synthetic never opens the verified backup."""
import ctypes as C
from contextlib import ExitStack, closing
from ctypes import wintypes as W
import hashlib
import json
from pathlib import Path
import re
import os
import sys
import time
import types
import unicodedata

_DLL = os.add_dll_directory(r"D:\application\anaconda3\Library\bin")
import sqlite3 as S

HERE = Path(r"D:\myProject\chatcoder\tools")
HELPER_SHA = "60c3bd95d039213a02513d89c1ee164ad4360a6071303a60ceaf64e9242f111f"
BACKUP = Path(r"C:\Users\yueyuqingtian\AppData\Local\ChatCoder-Private-Gray-Snapshot-20261222-01\legacy-chatcoder-consistent.db")
BACKUP_SHA = "ea2b9d0392929bd1cc9a14da846a1097636bdb1d594871ab1dd54204ccd4eaf4"
TEMP = Path(r"C:\Users\yueyuqingtian\AppData\Local\Temp")
NONCE = "ea081bd90b534d8fab94405f044fbf85"
PROJECT = "chatcoderChat"
MAX_ID, MAX_SESSION, MAX_MESSAGE, MAX_TEXT = 9_007_199_254_740_991, 20, 80, 8192
EXPECTED = {
    "projects": {"id", "name"},
    "sessions": {"id", "project_id", "status", "side_parent_id", "side_kind"},
    "messages": {"id", "session_id", "thread_id", "sender_type", "msg_type", "content", "deleted"},
}
FORMAT = """
CREATE TABLE projects(id INTEGER PRIMARY KEY,name TEXT NOT NULL) STRICT;
CREATE TABLE sessions(id INTEGER PRIMARY KEY,project_id INTEGER NOT NULL REFERENCES projects(id),title TEXT NOT NULL,status TEXT NOT NULL) STRICT;
CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER NOT NULL REFERENCES sessions(id),
  thread_id INTEGER,sender_type TEXT NOT NULL,msg_type TEXT NOT NULL,content TEXT NOT NULL,
  deleted INTEGER NOT NULL CHECK(deleted IN (0,1))) STRICT;
"""
SQL_SESSIONS = """
SELECT id,status FROM main.sessions WHERE project_id=? AND typeof(id)='integer' AND id BETWEEN 1 AND ?
  AND side_parent_id IS NULL AND side_kind IS NULL AND status COLLATE BINARY IN ('active','archived')
ORDER BY id DESC LIMIT ?
"""
SQL_MESSAGES = """
SELECT m.sender_type,
  CASE WHEN typeof(m.content)='text' AND length(CAST(m.content AS BLOB))<=65536
    THEN CASE WHEN json_valid(m.content)
      THEN CASE WHEN json_type(m.content)='object' AND json_type(m.content,'$.text')='text'
        AND json(json_remove(m.content,'$.text','$.agent_name'))='{}'
        AND length(CAST(json_extract(m.content,'$.text') AS BLOB))<=8192
      THEN json_extract(m.content,'$.text') END END END
FROM main.messages m JOIN main.sessions s ON s.id=m.session_id
WHERE s.project_id=? AND s.id=? AND s.side_parent_id IS NULL AND s.side_kind IS NULL
  AND m.thread_id IS NULL AND m.deleted IS 0 AND m.msg_type COLLATE BINARY='text'
  AND m.sender_type COLLATE BINARY IN ('user','agent')
  AND typeof(m.id)='integer' AND m.id BETWEEN 1 AND ?
ORDER BY m.id DESC LIMIT ?
"""
SAFE_PUNCT = set(" .,!?:;()\"'，。！？；：、（）《》「」『』…—–·")
BAD = re.compile(r"(?i)(?:\b(?:https?|ftp|sftp|www|mailto|file|localhost|data|"
                 r"powershell|cmd|bash|curl|wget|ssh|git|grep|username|account|password|"
                 r"apikey|api[_ -]?key|access[_ -]?key|token|secret|cookie|bearer|oauth|"
                 r"private[_ -]?key|appdata|localappdata|tool[_ -]?call)\b|"
                 r"账号|帳號|账户|帳戶|用户名|密码|密钥|凭据|令牌|邮箱|口令|私钥|身份证|"
                 r"工具调用|命令行|文件路径|系统路径|连接串|手机号|"
                 r"\b(?:sk|pk|ghp|gho|xox)[-_][A-Za-z0-9-]{5,}\b|"
                 r"\b[A-Za-z0-9]{18,}\b|[0-9][0-9 -]{5,}[0-9]|(?<=\w)\.(?=\w))")


class Hold(RuntimeError):
    pass


def need(test, code):
    if not test:
        raise Hold(code)


def text_allowed(text):
    if not isinstance(text, str) or not text or len(text.encode("utf-8")) > MAX_TEXT:
        return None
    txt = unicodedata.normalize("NFKC", text).strip()
    if (not txt or len(txt.encode("utf-8")) > MAX_TEXT or BAD.search(txt) or
            any(c not in SAFE_PUNCT and c not in "\n\r\t" and
                unicodedata.category(c)[0] not in "LMN" for c in txt)):
        return None
    return txt.replace("\r\n", "\n").replace("\r", "\n").replace("\t", " ")


def auth(action, name, sub, database, invoker):
    if invoker is not None or action in (S.SQLITE_ATTACH, S.SQLITE_DETACH):
        return S.SQLITE_DENY
    if action == S.SQLITE_SELECT:
        return S.SQLITE_OK
    if action == S.SQLITE_READ and database == "main" and sub in EXPECTED.get(name, ()):
        return S.SQLITE_OK
    if action == S.SQLITE_FUNCTION and isinstance(sub, str) and sub.lower() in {
        "typeof", "length", "json_valid", "json_type", "json", "json_remove", "json_extract",
    }:
        return S.SQLITE_OK
    return S.SQLITE_DENY


def bind_source(c, deadline):
    c.set_progress_handler(lambda: int(time.monotonic() > deadline), 10000)
    for name, value in (("DEFENSIVE", True), ("TRUSTED_SCHEMA", False), ("ENABLE_TRIGGER", False),
                        ("ENABLE_VIEW", False), ("ENABLE_LOAD_EXTENSION", False),
                        ("NO_CKPT_ON_CLOSE", True)):
        option = getattr(S, "SQLITE_DBCONFIG_" + name)
        c.setconfig(option, value)
        need(c.getconfig(option) == value, "sqlite_guard")
    c.executescript("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY;")
    kinds = c.execute("SELECT name,type FROM pragma_table_list WHERE schema='main' "
                      "AND name IN ('projects','sessions','messages') ORDER BY name").fetchall()
    need(kinds == [("messages", "table"), ("projects", "table"), ("sessions", "table")],
         "legacy_table_shape")
    for table, cols in EXPECTED.items():
        args = c.execute("SELECT name,hidden FROM pragma_table_xinfo(?)", (table,)).fetchall()
        need(cols.issubset({name for name, hidden in args if hidden == 0}), "legacy_column_shape")
    c.set_authorizer(auth)


def selections(source, deadline):
    bind_source(source, deadline)
    selected = source.execute("SELECT id FROM main.projects WHERE typeof(name)='text' "
                              "AND name COLLATE BINARY=? LIMIT 2", (PROJECT,)).fetchall()
    need(len(selected) == 1 and type(selected[0][0]) is int and 1 <= selected[0][0] <= MAX_ID,
         "project_not_unique_positive_exact")
    owner = selected[0][0]
    sessions = []
    omitted = 0
    for old_session, status in source.execute(SQL_SESSIONS, (owner, MAX_ID, MAX_SESSION)):
        rows = source.execute(SQL_MESSAGES, (owner, old_session, MAX_ID, MAX_MESSAGE)).fetchall()
        accepted = []
        for role, raw in reversed(rows):
            txt = text_allowed(raw)
            if txt is None:
                omitted += 1
            else:
                accepted.append((role, txt))
        sessions.append((status, accepted))
    return sessions, omitted


def write_projection(target, sessions, omitted):
    n = 0
    target.executescript("PRAGMA journal_mode=DELETE; PRAGMA synchronous=FULL; PRAGMA foreign_keys=ON;"
                         "PRAGMA trusted_schema=OFF; BEGIN IMMEDIATE;" + FORMAT)
    target.execute("INSERT INTO projects VALUES(?,?)", (1, PROJECT))
    for sid, (status, accepted) in enumerate(sessions, 1):
        target.execute("INSERT INTO sessions VALUES(?,?,?,?)", (sid, 1, f"会话 {sid:02d}", status))
        for role, txt in accepted:
            n += 1
            target.execute("INSERT INTO messages VALUES(?,?,NULL,?,'text',?,0)",
                           (n, sid, role, json.dumps({"text":txt}, ensure_ascii=False, separators=(",", ":"))))
    target.commit()
    need(n > 0, "no_safe_text")
    return {"projects":1,"sessions":len(sessions),"messages":n,"omitted":omitted}


def verify_projection(c, expected):
    c.executescript("PRAGMA query_only=ON; PRAGMA temp_store=MEMORY; PRAGMA trusted_schema=OFF;")
    need(c.execute("PRAGMA quick_check").fetchall() == [("ok",)] and
         c.execute("PRAGMA foreign_key_check").fetchone() is None, "projection_integrity")
    need(c.execute("SELECT name,type FROM main.sqlite_schema "
                   "ORDER BY name").fetchall() == [("messages","table"),("projects","table"),("sessions","table")],
         "projection_catalog")
    columns = {"projects":{"id","name"}, "sessions":{"id","project_id","title","status"},
               "messages":{"id","session_id","thread_id","sender_type","msg_type","content","deleted"}}
    for name, desired in columns.items():
        need({r[0] for r in c.execute("SELECT name FROM pragma_table_xinfo(?)",(name,))} == desired and
             c.execute(f"SELECT count(*) FROM main.{name}").fetchone() == (expected[name],),
             "projection_shape")
    need(c.execute("SELECT id,name FROM main.projects").fetchall() == [(1, PROJECT)], "projection_owner")


def harness(deadline):
    need(Path(__file__).resolve() == HERE/"gray-review-projector.py", "wrong_projector_location")
    p = HERE/"gray-review-snapshot.py"
    need(p.resolve() == p and p.is_file() and p.stat().st_size < 64000, "snapshot_helper_path")
    raw = p.read_bytes()
    need(hashlib.sha256(raw).hexdigest() == HELPER_SHA, "snapshot_helper_identity")
    m = types.ModuleType("pinned_snapshot_primitives")
    exec(compile(raw, str(p), "exec"), m.__dict__)
    m.DEADLINE = deadline
    return m


class AclSize(C.Structure):
    _fields_ = [("count", W.DWORD), ("used", W.DWORD), ("free", W.DWORD)]


def private_acl(m, h, *, protected):
    A = C.WinDLL("advapi32", use_last_error=True)

    def bind(lib, name, result, *args):
        f = getattr(lib, name)
        f.restype, f.argtypes = result, args
        return f

    P = C.c_void_p
    pp = C.POINTER(P)
    get_security = bind(A, "GetSecurityInfo", W.DWORD, W.HANDLE, C.c_int, W.DWORD,
                        pp, pp, pp, pp, pp)
    get_control = bind(A, "GetSecurityDescriptorControl", W.BOOL, P,
                       C.POINTER(W.WORD), C.POINTER(W.DWORD))
    get_size = bind(A, "GetAclInformation", W.BOOL, P, P, W.DWORD, C.c_int)
    get_ace = bind(A, "GetAce", W.BOOL, P, W.DWORD, pp)
    equal = bind(A, "EqualSid", W.BOOL, P, P)
    valid = bind(A, "IsValidSid", W.BOOL, P)
    well = bind(A, "CreateWellKnownSid", W.BOOL, C.c_int, P, P, C.POINTER(W.DWORD))
    open_token = bind(A, "OpenProcessToken", W.BOOL, W.HANDLE, W.DWORD, C.POINTER(W.HANDLE))
    token_info = bind(A, "GetTokenInformation", W.BOOL, W.HANDLE, C.c_int, P, W.DWORD, C.POINTER(W.DWORD))
    process = bind(m.K, "GetCurrentProcess", W.HANDLE)
    free = bind(m.K, "LocalFree", P, P)
    owner, dacl, sd = P(), P(), P()
    token = W.HANDLE()
    token_data = (C.c_uint64 * 128)()
    system_sid = (C.c_uint32 * 24)()
    used = W.DWORD()
    sid_size = W.DWORD(C.sizeof(system_sid))
    record = AclSize()
    flags = W.WORD()
    try:
        need(open_token(process(), 8, C.byref(token)) and
             token_info(token, 1, C.byref(token_data), C.sizeof(token_data), C.byref(used)) and
             well(22, None, C.byref(system_sid), C.byref(sid_size)), "private_uid")
        uid = C.cast(token_data, C.POINTER(P))[0]
        need(valid(uid) and get_security(h, 1, 5, C.byref(owner), None, C.byref(dacl), None,
                                        C.byref(sd)) == 0, "private_descriptor")
        need(bool(owner) and equal(owner, uid) and dacl and
             get_control(sd, C.byref(flags), C.byref(used)) and
             (not protected or flags.value & 0x1000) and
             get_size(dacl, C.byref(record), C.sizeof(record), 2) and
             record.count == 2, "private_acl")
        seen = set()
        for i in range(2):
            ace = P()
            need(get_ace(dacl, i, C.byref(ace)) and ace.value, "private_ace")
            kind, aflags = (C.c_ubyte * 2).from_address(ace.value)
            mask = W.DWORD.from_address(ace.value + 4).value
            ace_sid = P(ace.value + 8)
            need(kind == 0 and not aflags & 8 and (not protected or not aflags & 16) and
                 aflags & 3 == 3 and mask == 0x001F01FF and valid(ace_sid), "private_ace")
            if equal(uid, ace_sid):
                seen.add("uid")
            elif equal(ace_sid, C.byref(system_sid)):
                seen.add("system")
            else:
                raise Hold("private_ace")
        need(seen == {"uid","system"}, "private_ace")
    finally:
        if sd:
            free(sd)
        if token:
            m.close(token)


def project_actual(nonce):
    need(nonce == NONCE, "invalid_owned_nonce")
    deadline = time.monotonic() + 125
    m = harness(deadline)
    # Use the exact loaded Anaconda SQLite DLL admitted by the pinned helper.
    need(m.SQL is S, "sqlite_engine_identity")
    root = TEMP / ("ChatCoder-Gray-Review-" + nonce)
    capsule = root / "capsule"
    stage, final = capsule/"review-incomplete.part", capsule/"review.sqlite3"
    manstage, manifest = capsule/"manifest-incomplete.part", capsule/"review-manifest.json"
    with ExitStack() as dest, ExitStack() as source_lease:
        _, d0 = m.pins(dest, capsule)
        root_h, root_id = m.opened(dest, root, 0x20081, m.SHARE_R | m.SHARE_W, True)
        private_acl(m, root_h, protected=True)
        need(not capsule.exists(), "existing_capsule")
        need(not any(m.sidecars(BACKUP)), "snapshot_not_standalone")
        sv, s0 = m.pins(source_lease, BACKUP)
        sh, sid = m.opened(source_lease, BACKUP, m.READ, m.SHARE_R)
        need(sid[0] == sv and 512 <= sid[2] <= 16 * 1024**3 and m.sha(sh) == BACKUP_SHA and
             m.witness(sh, BACKUP) == sid and not any(m.sidecars(BACKUP)), "snapshot_digest_identity")
        with closing(S.connect(BACKUP.as_uri()+"?mode=ro&immutable=1",uri=True,timeout=0)) as source:
            sessions, omitted = selections(source, deadline)
        need(m.witness(sh, BACKUP) == sid and not any(m.sidecars(BACKUP)), "snapshot_identity_changed")
        for h, path, identity in s0:
            need(m.witness(h, path, True)[:2] == identity, "snapshot_ancestor_changed")
        source_lease.close()
        need(any(msgs for _, msgs in sessions), "no_safe_text")
        capsule.mkdir(exist_ok=False)
        cap_h, cap_id = m.opened(dest, capsule, 0x20081, m.SHARE_R | m.SHARE_W, True)
        private_acl(m, cap_h, protected=False)
        with stage.open("xb"):
            pass
        tmp, old = m.opened(dest, stage, m.READ, m.SHARE_R|m.SHARE_W|m.SHARE_D)
        with closing(S.connect(stage.as_uri()+"?mode=rw",uri=True,timeout=0)) as writer:
            counts = write_projection(writer, sessions, omitted)
        snug, actual = m.opened(dest, stage, m.READ, m.SHARE_R|m.SHARE_D)
        need(old[:2] == actual[:2] and 512 <= actual[2] <= 64*1024**2 and
             not any(m.sidecars(stage)), "projection_standalone_identity")
        with closing(S.connect(stage.as_uri()+"?mode=ro&immutable=1",uri=True,timeout=0)) as target:
            verify_projection(target, counts)
        digest = m.sha(snug)
        data = {"schema":"chatcoder-gray-review-capsule-v1", "source_kind":"authorized_projection",
                "sqlite_sha256":digest, "sqlite_bytes":actual[2], "project_id":1,
                "parent_backup_sha256":BACKUP_SHA}
        with manstage.open("x", encoding="utf-8", newline="\n") as out:
            json.dump(data, out, separators=(",",":"))
            out.write("\n")
            out.flush()
            m.os.fsync(out.fileno())
        need(m.witness(root_h, root, True)[:2] == root_id[:2] and
             m.witness(cap_h, capsule, True)[:2] == cap_id[:2], "capsule_root_changed")
        for h, path, identity in d0:
            need(m.witness(h, path, True)[:2] == identity, "capsule_ancestor_changed")
        stage.rename(final)
        need(m.witness(snug, final) == actual and not any(m.sidecars(final)), "projection_publish_identity")
        manstage.rename(manifest)
    print(json.dumps({"projection":"private_authorized_projection", **counts,
                      "sqlite_bytes":data["sqlite_bytes"],"sqlite_sha256":data["sqlite_sha256"]},
                     separators=(",",":")),flush=True)


def test_source(duplicate=False, wrong_case=False):
    c=S.connect(":memory:")
    c.executescript("""
        CREATE TABLE projects(id INTEGER PRIMARY KEY,name TEXT,path TEXT);
        CREATE TABLE sessions(id INTEGER PRIMARY KEY,project_id INTEGER,status TEXT,side_parent_id INTEGER,side_kind TEXT,title TEXT);
        CREATE TABLE messages(id INTEGER PRIMARY KEY,session_id INTEGER,thread_id INTEGER,sender_type TEXT,msg_type TEXT,content TEXT,deleted INT);
        CREATE TABLE excluded_secrets(x TEXT);
        INSERT INTO projects VALUES(73,'chatcoderChat','old-path'),(3,'sibling','excluded-path'),
                                     (4,'CHATCODERCHAT','excluded-path'),(5,'chatcoderChat ','excluded-path');
        INSERT INTO sessions VALUES(721,73,'active',NULL,NULL,'EXCLUDED TITLE'),
           (722,73,'active',721,'sub','SIDE SESSION'),(88,3,'active',NULL,NULL,'NEIGHBOR');
        INSERT INTO excluded_secrets VALUES('SECRET TABLE');
    """)
    if duplicate:
        c.execute("INSERT INTO projects VALUES(74,?,?)",(PROJECT,"second"))
    if wrong_case:
        c.execute("DELETE FROM projects WHERE id=73")
    rows=[
        (400,721,None,"user","text",{"text":"这是一段合成讨论。"},0),
        (399,721,None,"agent","text",{"text":"The synthetic report is ready.", "agent_name":"DO NOT EXPORT"},0),
        (398,721,8,"agent","text",{"text":"CHILD EXCLUDED"},0),
        (397,721,None,"system","text",{"text":"SYSTEM EXCLUDED"},0),
        (396,721,None,"user","text",{"text":"DELETED EXCLUDED"},1),
        (395,721,None,"user","text",{"text":"NULL DELETED EXCLUDED"},None),
        (394,721,None,"agent","tool_call",{"text":"TOOL EXCLUDED"},0),
        (393,722,None,"user","text",{"text":"SIDE EXCLUDED"},0),
        (392,88,None,"user","text",{"text":"NEIGHBOR EXCLUDED"},0),
        (391,721,None,"user","text",{"text":"https://example.test"},0),
        (390,721,None,"user","text",{"text":r"C:\Users\Hidden\file.txt"},0),
        (389,721,None,"user","text",{"text":"账号是保密测试"},0),
        (388,721,None,"user","text",{"text":"附件", "attachments":["do not include"]},0),
        (387,721,None,"user","text",{"text":"a"*8193},0),
    ]
    c.executemany("INSERT INTO messages VALUES(?,?,?,?,?,?,?)",
                  [(*r[:5],json.dumps(r[5],ensure_ascii=False),r[6]) for r in rows])
    c.commit()
    return c


def synthetic():
    with closing(test_source()) as old, closing(S.connect(":memory:")) as out:
        chosen, skipped = selections(old,time.monotonic()+15)
        counts = write_projection(out,chosen,skipped)
        verify_projection(out,counts)
        need(counts == {"projects":1,"sessions":1,"messages":2,"omitted":5}, "synthetic_counts")
        msgs=out.execute("SELECT id,session_id,sender_type,content FROM messages ORDER BY id").fetchall()
        need([x[:3] for x in msgs] == [(1,1,"agent"),(2,1,"user")] and
             [json.loads(x[3]) for x in msgs] ==
             [{"text":"The synthetic report is ready."},{"text":"这是一段合成讨论。"}],
             "synthetic_projection")
        try:
            old.execute("SELECT x FROM excluded_secrets").fetchone()
        except S.DatabaseError:
            pass
        else:
            raise Hold("synthetic_authorizer_allowed_extra_table")
        try:
            old.execute("ATTACH DATABASE ':memory:' AS excluded_attachment")
        except S.DatabaseError:
            pass
        else:
            raise Hold("synthetic_authorizer_allowed_attach")
    with closing(test_source()) as bounded:
        bounded.executemany("INSERT INTO sessions VALUES(?,73,'active',NULL,NULL,'excluded title')",
                            [(n,) for n in range(800,824)])
        bounded.executemany("INSERT INTO messages VALUES(?,823,NULL,'user','text',?,0)",
                            [(500 + n,json.dumps({"text":f"Synthetic bounded item {n}."})) for n in range(85)])
        bounded.commit()
        picked, skipped = selections(bounded,time.monotonic()+15)
        need(len(picked) == 20 and len(picked[0][1]) == 80 and
             picked[0][1][0][1] == "Synthetic bounded item 5." and
             all(not x[1] for x in picked[1:]),"synthetic_selection_limits")
    for duplicate, wrong_case in ((True,False),(False,True)):
        with closing(test_source(duplicate,wrong_case)) as old:
            try:
                selections(old,time.monotonic()+10)
            except Hold as reason:
                need(str(reason) == "project_not_unique_positive_exact","synthetic_bad_name")
            else:
                raise Hold("synthetic_unbound_project_admitted")
    print(json.dumps({"synthetic":"pass",**counts,"exact_project_guard":2,"extra_table_guard":1,"attach_guard":1,"bounds_guard":1},
                     separators=(",",":")),flush=True)


if __name__ == "__main__":
    try:
        if sys.argv[1:] == ["--synthetic"]:
            synthetic()
        elif sys.argv[1:] == ["--review-verified-legacy"]:
            project_actual(NONCE)
        else:
            raise Hold("explicit_scope_required")
    except Hold as e:
        print("HOLD projector: " + str(e), file=sys.stderr)
        raise SystemExit(1)
    except Exception as e:
        # Never echo SQLite SQL, raw row content, filenames, environment or exceptions.
        print("HOLD projector: " + type(e).__name__, file=sys.stderr)
        raise SystemExit(1)
