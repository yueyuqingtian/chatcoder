"""R4: 只在 tmp_kernel_1217/be-recovery-* 下新建合成数据，离线运行已编译真实 Rust CLI。"""
from pathlib import Path
from contextlib import closing
from dataclasses import replace
import runpy,sqlite3,hashlib,subprocess,os,sys,json,shutil,time,re

ROOT=Path(__file__).resolve().parents[2]
QA=(ROOT/"tmp_kernel_1217").resolve(strict=True)
exe=Path(sys.argv[1]).resolve(strict=True)
out=Path(sys.argv[2]).resolve()
assert __debug__ and exe.is_relative_to(QA) and exe.suffix.lower()==".exe"
assert out.parent==QA and out.name.startswith("be-recovery-") and not out.exists()
out.mkdir()
live=out/"synthetic-live";archives=out/"offline-archive";reopened=out/"restored"
for x in (live,archives,reopened):x.mkdir()
h=lambda p:hashlib.sha256(p.read_bytes()).hexdigest()
results={"binary":h(exe),"script":h(Path(__file__)),"passed":False,"checks":[]}
env={k:v for k,v in os.environ.items() if k.upper() in {"WINDIR","SYSTEMROOT","SYSTEMDRIVE","NUMBER_OF_PROCESSORS","PATH","PATHEXT"}}
for k in ("HOME","USERPROFILE","APPDATA","LOCALAPPDATA","TEMP","TMP"):env[k]=str(out)
def cli(mode,src,dst,checksum=None,reason=None):
    assert src.is_relative_to(out) and dst.is_relative_to(out)
    env2=dict(env,CHATCODER_SQLITE=str(src),CHATCODER_SQLITE_RECOVERY_TARGET=str(dst))
    if checksum is not None:env2["CHATCODER_SQLITE_BACKUP_SHA256"]=checksum
    proc=subprocess.run([exe,mode],cwd=out,env=env2,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
                        stdin=subprocess.DEVNULL,timeout=14,encoding="utf8",errors="replace")
    data=json.loads(proc.stdout)
    assert proc.returncode==(0 if reason is None else 2) and data["ok"]==(reason is None),data
    assert data["published"]==(reason is None) and data["source_opened_for_write"] is False
    if reason:assert data["issues"]==[reason],data
    assert str(out) not in proc.stdout+proc.stderr
    return data
SELECTIONS="session_profile_selections"
def table_exists(c,table=SELECTIONS):
    return c.execute("select 1 from sqlite_schema where type='table' and name=?", (table,)).fetchone() is not None
def explicit_schema_cli(mode,src,upgrade_target=None):
    assert src.is_relative_to(out) and (upgrade_target is None or upgrade_target.is_relative_to(out))
    env2=dict(env,CHATCODER_SQLITE=str(src))
    if upgrade_target:env2["CHATCODER_SQLITE_UPGRADE_TARGET"]=str(upgrade_target)
    proc=subprocess.run([exe,mode],cwd=out,env=env2,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
        stdin=subprocess.DEVNULL,timeout=14)
    assert proc.returncode==0,(proc.returncode,proc.stderr)
    d=json.loads(proc.stdout)
    assert d["supported"] is True and str(out) not in proc.stdout.decode()+proc.stderr.decode()
    return d
def done(name):results["checks"].append(name)
def cols(c):return [r[1] for r in c.execute("pragma table_info(sessions)")]
def healthy(c):assert c.execute("pragma integrity_check").fetchall()==[("ok",)] and not c.execute("pragma foreign_key_check").fetchall()
def readonly(p):return closing(sqlite3.connect(p.as_uri()+"?mode=ro",uri=True))
def check_id(c,title):
    assert c.execute("select title from sessions where id=1").fetchone()==(title,)
    assert c.execute("select m.session_id,t.session_id from messages m join turns t on t.id=10 where m.id=21").fetchone()==(1,1)
    assert c.execute("select count(*) from fixture_notes").fetchone()[0]>0
def project_checked(c,old):
    for table,(names,rows) in old.items():
        fields=",".join('"'+n+'"' for n in names)
        assert c.execute(f'SELECT {fields} FROM "{table}" ORDER BY id').fetchall()==rows,table
fixture=runpy.run_path(str(ROOT/"tools/bench-addon-schema.py"))
try:
    src=live/"old.db"; backup=archives/"snapshot.db"; target=reopened/"candidate.db"
    case=next(x for x in fixture["cases"]() if x.name=="combined-wal")
    case=replace(case,tables=case.tables|{SELECTIONS})
    with closing(sqlite3.connect(src)) as writer:
        writer.execute("pragma journal_mode=WAL");writer.execute("pragma wal_autocheckpoint=0")
        fixture["build"](writer,case)
        writer.execute("insert into config_profiles(id,name,scope,project_id,data,is_active) values (401,'old selection','project',1,'{}',1)")
        writer.execute("update sessions set title='committed-in-WAL' where id=1");writer.commit()
        assert Path(str(src)+"-wal").stat().st_size>32
        prior=fixture["inspect_rows"](writer)
        results["verified_legacy_projection"]={"tables":len(prior),"rows":sum(len(rows) for _,rows in prior.values())}
        writer.execute("update sessions set title='not-yet-committed' where id=1")
        before=fixture["source_bytes"](src)
        ans=cli("--backup-db",src,backup)
        assert ans["file_sha256"]==h(backup) and ans["upgrade_needed"] and not ans["upgraded"]
        assert fixture["source_bytes"](src)==before
        with readonly(backup) as c:assert "message_revision" not in cols(c) and not table_exists(c);healthy(c);check_id(c,"committed-in-WAL");project_checked(c,prior)
        writer.rollback()
    done("WAL committed snapshot excludes later uncommitted write; source bytes unchanged; old schema not upgraded")
    checksum=h(backup); backup.chmod(0o444)
    ans=cli("--restore-db",backup,target,checksum)
    assert ans["from_backup_sha256"]==checksum and ans["file_sha256"]==h(target) and ans["upgraded"]
    assert h(backup)==checksum
    with readonly(target) as c:assert "message_revision" in cols(c);healthy(c);check_id(c,"committed-in-WAL");project_checked(c,prior)
    with readonly(target) as c:
        assert c.execute("select count(*) from session_profile_selections").fetchone()==(0,)
        assert c.execute("select id,is_active from config_profiles").fetchall()==[(401,1)]
    done("restore to different directory verifies SHA, upgrades old schema, preserves data/links")
    done("old legacy is_active preserved but not applied to any session")
    ix=(ROOT/"server-rs/src/store.rs").read_text(encoding="utf8")
    hot=re.search(r'const HOT:\s*&str\s*=\s*"(.*?)";',ix,re.S).group(1)
    with closing(sqlite3.connect(target)) as c:c.executescript(hot);c.commit()
    # 上一代 Rust 桌面基础目录结构（含 HOT 索引），只少本批新增表；不自动改来源。
    edge=live/"previous-desktop.db"
    desktop_source=(ROOT/"server-rs/src/desktop_profile.rs").read_text(encoding="utf8")
    app_id=int(re.search(r"const APP_ID: i64 = (0x[0-9a-fA-F]+);",desktop_source).group(1),16)
    with closing(sqlite3.connect(edge)) as c:
        # 语法与当前桌面一致，严格只省略新表。使用独立内容，不带旧库对照的扩展。
        for ddl in fixture["statements"](fixture["TABLES"]):
            if not ddl.startswith("CREATE TABLE "+SELECTIONS+" "):c.execute(ddl)
        c.executescript(fixture["INDEXES"]);c.executescript(hot)
        c.execute(f"pragma application_id={app_id}")
        c.execute("insert into projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) values(1,'preceding','synthetic/single-host',0,0,0,0)")
        c.execute("insert into config_profiles(id,name,scope,project_id,data,is_active) values(401,'preceding legacy','project',1,'{}',1)")
        c.commit()
        healthy(c)
    edge_hash=h(edge)
    measured=explicit_schema_cli("--schema-check",edge)
    assert measured["schema_status"]=="upgradeable" and measured["added_tables"]==[SELECTIONS],measured
    assert not measured["added_columns"] and not measured["added_indexes"] and h(edge)==edge_hash
    upgraded=live/"explicit-desktop-copy.db"
    measured=explicit_schema_cli("--upgrade-schema",edge,upgraded)
    assert measured["schema_status"]=="current" and measured["changed"] and h(edge)==edge_hash
    with readonly(edge) as c:assert not table_exists(c)
    with readonly(upgraded) as c:
        assert c.execute("select count(*) from session_profile_selections").fetchone()==(0,)
        assert c.execute("select id,is_active from config_profiles").fetchall()==[(401,1)]
        assert c.execute("select count(*) from sqlite_schema where name='idx_rs_usage_prev'").fetchone()==(1,)
        assert c.execute("pragma application_id").fetchone()==(app_id,)
        assert c.execute("select id,name from projects").fetchall()==[(1,"preceding")]
        healthy(c)
    edge_backup=archives/"previous-desktop.db"
    measured=cli("--backup-db",edge,edge_backup)
    assert measured["upgrade_needed"] and h(edge)==edge_hash
    with readonly(edge_backup) as c:
        assert not table_exists(c) and c.execute("pragma application_id").fetchone()==(app_id,)
    edge_restored=reopened/"previous-desktop.db"
    measured=cli("--restore-db",edge_backup,edge_restored,h(edge_backup))
    assert measured["upgraded"]
    with readonly(edge_restored) as c:
        assert c.execute("pragma application_id").fetchone()==(app_id,)
        assert c.execute("select count(*) from session_profile_selections").fetchone()==(0,)
        healthy(c)
    done("preceding Rust desktop keeps application_id across explicit copy and backup/restore")
    with closing(sqlite3.connect(target)) as c:
        c.execute("pragma foreign_keys=on")
        assert c.execute("select wr from pragma_table_list(?) where schema='main'",(SELECTIONS,)).fetchone()==(1,)
        for sql,params in [
            ("insert into session_profile_selections values(?,?,?)",(None,1,401)),
            ("insert into session_profile_selections(project_id,profile_id) values(?,?)",(1,401)),
            ("insert into session_profile_selections values(?,?,?)",(1,None,401)),
            ("insert into session_profile_selections values(?,?,?)",(1,1,None)),
        ]:
            try:c.execute(sql,params)
            except sqlite3.IntegrityError as e:assert e.sqlite_errorname=="SQLITE_CONSTRAINT_NOTNULL"
            else:raise AssertionError("selection accepted implicit/NULL identifiers")
        c.execute("insert into session_profile_selections values(1,1,401)");c.commit()
    done("selection table rejects implicit or NULL identifiers")
    current=archives/"current.sqlite";a=cli("--backup-db",target,current)
    assert not a["upgrade_needed"]
    restored=reopened/"current.sqlite";a=cli("--restore-db",current,restored,h(current))
    assert not a["upgraded"]
    with readonly(restored) as c:healthy(c);check_id(c,"committed-in-WAL");project_checked(c,prior)
    with readonly(restored) as c:
        assert c.execute("select count(*) from sqlite_schema where name='idx_rs_usage_prev'").fetchone()==(1,)
        assert c.execute("select * from session_profile_selections").fetchall()==[(1,1,401)]
    done("current schema with repository desktop hot indexes round-trips without migration")
    # 相同列与外键也不能冒充本格式：保留 ROWID 会把 NULL 主键隐式分配成另一会话。
    impostor=live/"rowid-layout.db";shutil.copyfile(target,impostor)
    with closing(sqlite3.connect(impostor)) as c:
        ddl=c.execute("select sql from sqlite_schema where name=?",(SELECTIONS,)).fetchone()[0]
        assert ddl.endswith("WITHOUT ROWID")
        c.execute("drop table session_profile_selections")
        c.execute(ddl.removesuffix("WITHOUT ROWID"));c.commit()
    h_impostor=h(impostor)
    for mode in ("--backup-db","--restore-db"):
        dest=reopened/("rowid-layout"+mode+".db")
        cli(mode,impostor,dest,h_impostor,"incompatible_table_constraints")
        assert not dest.exists() and h(impostor)==h_impostor
    done("reject selection table with implicit ROWID fallback")
    # 正确存在的父键不足以证明作用域一致；离线门槛还会检查作用域和项目。
    for name,sql in [
        ("other-project","update config_profiles set project_id=2 where id=401"),
        ("global-scope","update config_profiles set scope='global' where id=401"),
        ("moved-session","update sessions set project_id=2 where id=1"),
    ]:
        contaminated=live/(name+".db");shutil.copyfile(target,contaminated)
        with closing(sqlite3.connect(contaminated)) as c:
            c.execute("pragma foreign_keys=on")
            c.execute("insert into projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree) values(2,'other','synthetic/other',0,0,0,0)")
            c.execute(sql);c.commit();healthy(c)
        oldhash=h(contaminated)
        for mode in ("--backup-db","--restore-db"):
            dest=reopened/(name+mode+".db");cli(mode,contaminated,dest,oldhash,"incompatible_profile_selection")
            assert h(contaminated)==oldhash and not dest.exists()
        done("reject wrong selection scope: "+name)
    # FKs delete only selection records. Parent project deletion still follows existing
    # restrictions between projects/sessions/profiles; test two executable cascades explicitly.
    with readonly(restored) as c:
        cascades={(r[2],r[3],r[4],r[6]) for r in c.execute("pragma foreign_key_list(session_profile_selections)")}
        assert cascades=={("projects","project_id","id","CASCADE"),("sessions","session_id","id","CASCADE"),
                          ("config_profiles","profile_id","id","CASCADE")}
    for name,sql in [("config-profile","delete from config_profiles where id=401"),
                     ("session","delete from sessions where id=101")]:
        probe=live/("cascade-"+name+".db");shutil.copyfile(restored,probe)
        with closing(sqlite3.connect(probe)) as c:
            c.execute("pragma foreign_keys=on")
            c.execute("insert into sessions(id,project_id,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used) values(101,1,'idle',0,'default',0,'none',0)")
            c.execute("insert into session_profile_selections values(101,1,401)")
            c.execute(sql);c.commit()
            actual=c.execute("select * from session_profile_selections order by session_id").fetchall()
            assert actual==([] if name=="config-profile" else [(1,1,401)]),actual
            healthy(c)
        done("selection cleanup on parent deletion: "+name)
    for reason,digest in [("expected_backup_sha256_required",None),("invalid_backup_sha256","bad"),
                          ("backup_sha256_mismatch","0"*64)]:
        absent=reopened/(reason+".db");cli("--restore-db",backup,absent,digest,reason);assert not absent.exists()
        done(reason)
    for suffix in ("","-wal","-shm","-journal"):
        dst=reopened/("busy"+(suffix or "-main")+".db");side=Path(str(dst)+suffix)
        side.write_bytes(b"fixture: keep")
        cli("--restore-db",backup,dst,checksum,"target_exists")
        assert side.read_bytes()==b"fixture: keep" and (dst.exists()==(suffix==""))
        done("refuse destination existing "+(suffix or "main"))
    cli("--restore-db",backup,backup,checksum,"target_exists");assert h(backup)==checksum;done("refuse alias to input file")
    for suffix in ("-wal","-journal","-shm"):
        inc=archives/("src"+suffix+".db");shutil.copyfile(backup,inc)
        side=Path(str(inc)+suffix);side.write_bytes(b"fixture: keep")
        dest=reopened/(inc.stem+"-out.db")
        cli("--restore-db",inc,dest,checksum,"standalone_backup_required")
        assert not dest.exists() and h(inc)==checksum and side.read_bytes()==b"fixture: keep"
        done("reject detached backup with sidecar "+suffix)
    invalid=live/"damaged.db";invalid.write_bytes(b"synthetic invalid database"*180)
    for mode in ("--backup-db","--restore-db"):
        dest=reopened/(mode.strip("-")+".db");cli(mode,invalid,dest,h(invalid),"schema_or_copy_failed")
        assert not dest.exists()
    done("corruption refused even with matching checksum")
    orphan=live/"orphan-row.db";shutil.copyfile(target,orphan)
    with closing(sqlite3.connect(orphan)) as c:
        c.execute("pragma foreign_keys=off");c.execute("update sessions set project_id=905463 where id=1");c.commit()
        assert c.execute("pragma foreign_key_check").fetchall()
    unsupported=live/"unknown-layout.db"
    with closing(sqlite3.connect(unsupported)) as c:
        fixture["build"](c,next(k for k in fixture["cases"]() if k.name=="trigger"))
    for source,reason in [(orphan,"incompatible_references"),(unsupported,"unsupported_active_schema")]:
        before=h(source)
        for mode in ("--backup-db","--restore-db"):
            dest=reopened/(source.stem+mode+".db");cli(mode,source,dest,before,reason)
            assert not dest.exists() and h(source)==before
        done("refuse "+reason+" with unchanged source and no target")
    # 两个真实导出进程抢同一目标：只允许一个发布；输家不得覆盖胜者。
    race=archives/"two-exports.db"
    racenv=dict(env,CHATCODER_SQLITE=str(target),CHATCODER_SQLITE_RECOVERY_TARGET=str(race))
    racers=[subprocess.Popen([exe,"--backup-db"],env=racenv,cwd=out,stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,
        stderr=subprocess.PIPE) for _ in range(2)]
    try:
        replies=[json.loads(proc.communicate(timeout=14)[0]) for proc in racers]
    finally:
        for proc in racers:
            if proc.poll() is None:proc.kill();proc.communicate(timeout=3)
    assert sorted(proc.returncode for proc in racers)==[0,2],replies
    win,lose=sorted(replies,key=lambda r:not r["published"])
    assert win["file_sha256"]==h(race) and lose["issues"][0] in {"target_exists","cannot_publish_without_overwrite"}
    with readonly(race) as c:healthy(c);project_checked(c,prior)
    done("two separate processes cannot replace each other's destination")
    hard_alias=archives/"hard-alias.db";os.link(backup,hard_alias)
    cli("--restore-db",backup,hard_alias,checksum,"target_exists");assert h(hard_alias)==checksum
    done("refuse alternate hard-link name of source")
    for mode in ("--backup-db","--restore-db"):
        proc=subprocess.run([exe,mode],env=env,cwd=out,stdout=subprocess.PIPE,stderr=subprocess.PIPE,
            stdin=subprocess.DEVNULL,timeout=10)
        assert proc.returncode==2 and json.loads(proc.stdout)["issues"]==["missing_explicit_path"]
    proc=subprocess.run([exe,"--backup-db","--writable"],env=env,cwd=out,stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,stdin=subprocess.DEVNULL,timeout=10)
    assert proc.returncode==2 and json.loads(proc.stdout)["issues"]==["exclusive_schema_mode_required"]
    done("offline modes require explicit paths and are exclusive of server flags")
    # 独占读锁会失败，不得返回空备份或创建目标。回滚后同一路径可重新尝试。
    with closing(sqlite3.connect(target)) as lock:
        assert lock.execute("pragma journal_mode=delete").fetchone()==("delete",)
        lock.execute("begin exclusive")
        dest=archives/"contended.db";cli("--backup-db",target,dest,reason="schema_or_copy_failed")
        assert not dest.exists();lock.rollback()
    cli("--backup-db",target,dest);done("exclusive lock rejects, independent retry succeeds")
    assert not list(out.rglob(".chatcoder-migration-*"))
    # 对本测试自己创建的子进程做异常退出演练；保留未发布的临时文件作证，不批量删除。
    crash=out/"crash";crash.mkdir();after=crash/"not-yet-published.db"
    with closing(sqlite3.connect(target)) as lock:
        lock.execute("begin exclusive")
        child=subprocess.Popen([exe,"--backup-db"],cwd=out,env=dict(env,CHATCODER_SQLITE=str(target),
            CHATCODER_SQLITE_RECOVERY_TARGET=str(after)),stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.PIPE)
        try:
            limit=time.monotonic()+4
            while not list(crash.glob(".chatcoder-migration-*.tmp")) and time.monotonic()<limit:
                assert child.poll() is None,"fixture missed the staging interval"
                time.sleep(.005)
            assert child.poll() is None and list(crash.glob(".chatcoder-migration-*.tmp"))
            child.kill();child.communicate(timeout=3)
            assert child.returncode!=0 and not after.exists()
        finally:
            if child.poll() is None:child.kill();child.communicate(timeout=3)
            lock.rollback()
    cli("--backup-db",target,after)
    with readonly(after) as c:healthy(c);check_id(c,"committed-in-WAL");project_checked(c,prior)
    done("abrupt exit during locked snapshot does not publish; retry ignores orphan staging")
    results["orphan_staging_preserved_for_review"]=len(list(crash.glob(".chatcoder-migration-*.tmp")))
    results["passed"]=True
finally:
    (out/"report.json").write_text(json.dumps(results,indent=2,ensure_ascii=False),encoding="utf8")
print(json.dumps(results,ensure_ascii=False))
