"""归档确认：同源正式 Vue 构建与真实 Rust；所有写入只用全新合成 SQLite 库。"""
from argparse import ArgumentParser
from contextlib import closing, contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import tempfile
from urllib.parse import unquote, urlsplit

from playwright.sync_api import expect, sync_playwright

@contextmanager
def service(exe, root):
    db=root/"isolated.db"
    env={k:v for k,v in os.environ.items() if k.upper() in {"PATH","SYSTEMROOT","WINDIR","PATHEXT","SYSTEMDRIVE"}}
    env.update(CHATCODER_SQLITE=str(db),SERVER_PORT="0",HOME=str(root),TEMP=str(root),TMP=str(root),
               USERPROFILE=str(root),APPDATA=str(root),LOCALAPPDATA=str(root),
               CHATCODER_LOCAL_CHAT_URL="http://127.0.0.1:1/v1/chat/completions")
    with (root/"service.log").open("wb") as log:
        child=subprocess.Popen([str(exe),"--init-empty"],cwd=root,env=env,stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,stderr=log,creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0))
        try:
            ready=json.loads(child.stdout.readline())
            assert ready["pid"]==child.pid and ready["engine"]=="rust" and ready["writable"],ready
            yield "http://127.0.0.1:"+str(int(ready["port"])),db
        finally:
            if child.poll() is None:
                child.terminate()
            child.wait(timeout=10)


def add_session(c, sid, pid, title, status, side=None):
    c.execute("""INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,
                last_prompt_tokens,goal_status,goal_turns_used,side_parent_id,side_kind)
                VALUES(?,?,?,?,0,'agent',0,'',0,?,?)""",(sid,pid,title,status,side,"side" if side else None))


def read_db(db):
    with closing(sqlite3.connect(db.as_uri()+"?mode=ro",uri=True)) as c:
        projects=c.execute("SELECT id,archived FROM projects ORDER BY id").fetchall()
        sessions=c.execute("SELECT id,status FROM sessions ORDER BY id").fetchall()
        assert c.execute("PRAGMA quick_check").fetchone()==("ok",)
        return projects,sessions


def run(dist, exe, out):
    assert __debug__ and (dist/"index.html").is_file() and not out.is_relative_to(dist)
    assert exe.is_file()
    manifest=dist.parent/"native-graph.json"
    if manifest.is_file():
        source=json.loads(manifest.read_text(encoding="utf-8"))["sourceSha256"]
    else:
        source=None
    with exe.open("rb") as f:
        rust_sha=hashlib.file_digest(f,"sha256").hexdigest()
    out.mkdir(parents=True,exist_ok=False)
    report={"rust_sha256":rust_sha,"vue_source":source,"calls":[],"blocked":[],"errors":[]}
    with (
        tempfile.TemporaryDirectory(prefix="chatcoder-archive-scope-") as tmp,
        service(exe,Path(tmp)) as (url,db),
    ):
        with closing(sqlite3.connect(db)) as c, c:
            assert c.execute("SELECT count(*) FROM projects").fetchone()==(0,)
            assert c.execute("SELECT count(*) FROM sessions").fetchone()==(0,)
            c.executemany("""INSERT INTO projects(id,name,path,auto_scan_rules,pinned,archived,is_worktree,parent_project_id)
                        VALUES(?,?,?,0,0,?,?,?)""",[
                            (11,"范围根项目",str(Path(tmp)/"root"),1,0,None),
                            (12,"范围工作树",str(Path(tmp)/"wt"),0,1,11),
                            (99,"无关项目",str(Path(tmp)/"else"),1,0,None)])
            add_session(c,101,11,"归档主会话","archived")
            add_session(c,102,12,"当前主会话","active")
            add_session(c,103,12,"侧会话","active",102)
            add_session(c,201,99,"独立归档会话","archived")
        with sync_playwright() as pw:
            browser=pw.chromium.launch(headless=True)
            page=browser.new_page(viewport={"width":1390,"height":870},service_workers="block")
            page.on("pageerror",lambda e:report["errors"].append(str(e)))
            page.route_web_socket(re.compile(r"^wss?://"),lambda _:None)
            def route(request):
                u=urlsplit(request.request.url)
                method=request.request.method
                if u.netloc==urlsplit(url).netloc:
                    if u.path.startswith("/api/") and method=="GET":
                        return request.continue_()
                    if u.path=="/api/archive/purge" and method=="POST":
                        body=request.request.post_data_json
                        assert body["archive_action"] in ("preview","confirm")
                        assert "project_ids" not in body and "session_ids" not in body
                        report["calls"].append([body["archive_action"],body["scope_project_ids"],body["scope_session_ids"]])
                        return request.continue_()
                    if u.path=="/api/sessions/201" and method=="PATCH" and request.request.post_data_json=={"status":"active"}:
                        report["calls"].append(["restore",201])
                        return request.continue_()
                    f=(dist/unquote(u.path.lstrip("/"))).resolve()
                    if method=="GET" and f.is_relative_to(dist) and f.is_file():
                        return request.fulfill(path=f)
                report["blocked"].append([method,u.path])
                return request.abort()
            page.route(re.compile(r"^https?://"),route)
            page.goto(url+"/index.html",timeout=90000)
            page.locator(".sb-user-settings:not(.sb-archived-toggle)").first.click()
            page.locator('.wb-settings button[data-page="archive"]').click()
            view=page.locator(".wb-archive")
            dialog=page.get_by_role("dialog")
            def arm(row, related):
                view.get_by_role("checkbox",name="选择"+row,exact=True).click()
                view.get_by_role("button",name="批量删除",exact=True).click()
                expect(dialog).to_contain_text(str(related)+" 个关联子会话")
            def confirm():
                dialog.get_by_role("button",name="永久删除",exact=True).click()
                expect(dialog).to_have_count(0)
            select_root="项目 范围根项目"
            arm(select_root,1)
            expect(dialog).to_contain_text("2 个主会话（其中 1 个未归档）")
            before=read_db(db)
            assert before==([(11,1),(12,0),(99,1)],[(101,"archived"),(102,"active"),(103,"active"),(201,"archived")])
            no_token=page.request.post(url+"/api/archive/purge",data={"archive_action":"confirm",
                "scope_project_ids":[11],"scope_session_ids":[]})
            assert no_token.status==422 and read_db(db)==before
            with closing(sqlite3.connect(db)) as c, c:
                add_session(c,104,12,"新关联侧会话","active",103)
            after_change=read_db(db)
            confirm()
            expect(view).to_contain_text("未删除。影响范围已变化")
            assert read_db(db)==after_change
            expect(view.get_by_role("checkbox",name="选择"+select_root,exact=True)).to_be_checked()
            view.get_by_role("button",name="批量删除",exact=True).click()
            expect(dialog).to_contain_text("2 个关联子会话")
            page.screenshot(path=out/"scope.png")
            confirm()
            expect(view).to_contain_text("已永久删除 2 个项目、4 个会话")
            assert read_db(db)==([(99,1)],[(201,"archived")])
            arm("会话 独立归档会话",0)
            # 另一个窗口正常恢复后，先前的确认必须拒绝、不是删除恢复后的会话。
            response=page.request.patch(url+"/api/sessions/201",data={"status":"active"})
            assert response.ok
            confirm()
            expect(view).to_contain_text("未删除。选择中有项目或会话已被恢复")
            assert read_db(db)==([(99,1)],[(201,"active")])
            response=page.request.patch(url+"/api/sessions/201",data={"status":"archived"})
            assert response.ok
            view.get_by_role("button",name="刷新",exact=True).click()
            expect(view).to_contain_text("独立归档会话")
            view.get_by_role("button",name="恢复会话 独立归档会话",exact=True).click()
            expect(view).to_contain_text("已恢复 1 项")
            assert read_db(db)==([(99,1)],[(201,"active")])
            report["checks"]={"missing_confirmation_rejected":True,"new_dependency_rejected":True,"current_scope_deleted":True,
                              "restore_race_rejected":True,"ordinary_restore":True}
            browser.close()
    (out/"report.json").write_text(json.dumps(report,ensure_ascii=False,indent=2),encoding="utf8")
    print(json.dumps(report,ensure_ascii=False))
    assert not report["blocked"] and not report["errors"],report


if __name__=="__main__":
    p=ArgumentParser()
    p.add_argument("dist",type=Path)
    p.add_argument("exe",type=Path)
    p.add_argument("out",type=Path)
    a=p.parse_args()
    run(a.dist.resolve(),a.exe.resolve(),a.out.resolve())
