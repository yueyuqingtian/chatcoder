"""仅对本次新建无远端仓的 Git 智能 HTTP 读取做回环测试；没有远端写入入口。"""
from contextlib import closing, contextmanager
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import sys
from threading import Thread

import httpx
import differential as qa
from git_http_fixture import Registry

side, exe = sys.argv[1:]
home = Path.home()
assert home.parent == qa.ROOT and side in ("python", "rust") and side == home.name
assert qa.ROOT.parent.name.startswith("chatcoder-synthetic-")
db = qa.HERE / (side + ".db")
sources = home/"incoming"
plugins = home/".chatcoder/plugins"
skills = home/"skill-repos"
repo = sources/"catalog"
assert not db.exists() and not sources.exists() and not plugins.exists() and not skills.exists()
assert os.environ["DATABASE_URL"] == f"sqlite+aiosqlite:///./{side}.db"
rust = side == "rust"
route = "plugins/install-git"
results, requests = [], []


def git(*args, data=None, extra=None):
    proc = subprocess.run(["git", *args], input=data, cwd=repo,
                          env={**os.environ, **(extra or {})}, timeout=15, capture_output=True,
                          creationflags=getattr(subprocess,"CREATE_NO_WINDOW",0), check=True)
    return proc.stdout


def revise(text, *, initial=False):
    if initial:
        plugins.mkdir(parents=True)
        skills.mkdir(parents=True)
        (repo/"skills"/"notes").mkdir(parents=True)
        git("init", "-q")
        (repo/"plugin.json").write_text(json.dumps({"name":"trial","displayName":"本地示例",
            "version":"1.0","skills":"skills"},ensure_ascii=False),encoding="utf8")
        (repo/"skills/brief.md").write_text("---\nname: Brief\ndescription: 收集摘要\n---\n短文", encoding="utf8")
    (repo/"skills/notes/SKILL.md").write_text("---\nname: Notes\ntrigger: abc\n---\n"+text,encoding="utf8")
    git("add","--","plugin.json","skills")
    git("-c","user.name=QA","-c","user.email=qa@localhost","-c","commit.gpgsign=false","commit","-qm","fixture")
    return git("rev-parse","HEAD").decode().strip()


@contextmanager
def backend(label, *, writable=True):
    cmd=([exe]+(["--writable"] if writable else [])) if rust else [sys.executable,"-B","-u",qa.__file__,"serve"]
    with qa.start(label,{},cmd,db) as base:
        with httpx.Client(base_url=base+"/api/",trust_env=False,timeout=55) as client:
            yield client


def ok(reply):
    assert reply.status_code==200,(reply.status_code,reply.text[:170], requests[-4:])
    return reply.json()


def sync(client,url,registered,expected):
    result=ok(client.post(f"skills/repos/{registered['id']}/sync"))
    assert result["repo"]==dict(registered,synced=True,skill_count=2)
    assert result["repo"]["url"]==url
    cards=sorted(result["skills"],key=lambda row:row["name"])
    assert [card["name"] for card in cards]==["brief","notes"]
    assert cards[1]["trigger"]=="abc" and cards[1]["content"]==expected
    assert cards[0]["display_name"]=="Brief" and cards[0]["description"]=="收集摘要"
    assert ok(client.get("skills/repos"))==[result["repo"]]
    return cards


def check(url):
    with backend(side) as client:
        if rust:
            assert client.post(route,json={"repo_url":"https://example.invalid/unapproved.git"}).status_code==403
            assert client.post("skills/repos/aaaaaa999999/sync").status_code==404
            assert not requests
        result=ok(client.post(route,json={"repo_url":url}))
        assert Path(result.pop("path"))==plugins/"local/trial"
        assert result["ok"] and result["skills"]==2 and result["connectorCount"]==0,result
        results.append(result)
        assert len(ok(client.get("plugins/installed")))==1
        if rust:
            with closing(sqlite3.connect(db)) as c:
                assert c.execute("SELECT is_active FROM skills WHERE source='plugin'").fetchall()==[(0,),(0,)]
            installed=json.loads((plugins/"installed_plugins.json").read_bytes())["plugins"]["trial@local"][0]
            assert installed["source"]==url and installed["sourceRevision"]==git("rev-parse","HEAD").decode().strip()
            assert installed["enabled"] is False
            assert client.post(route,json={"repo_url":url}).status_code==409
        registered=ok(client.post("skills/repos",json={"url":url,"name":"QA"}))
        sync_path=f"skills/repos/{registered['id']}/sync"
        # 首次同步、内容相同的重复同步、更新为新版本，均按真实 HTTP 对照。
        results.append(sync(client,url,registered,"版本一"))
        assert sync(client,url,registered,"版本一")==results[-1]
        rev=revise("版本二")
        results.append(sync(client,url,registered,"版本二"))
        output=skills/registered["id"]/"skills"/"notes"/"SKILL.md"
        assert output.read_text(encoding="utf-8").endswith("版本二")
        assert ok(client.post("skills/repos/import",json={"repo_id":registered["id"],"skill_name":"notes"}))["ok"]
        if rust:
            assert len(list(skills.glob(".retained-*")))==1
        output.write_text("用户修改",encoding="utf8")
        assert client.post(sync_path).status_code==(409 if rust else 400)
        assert output.read_text(encoding="utf8")=="用户修改"
        assert ok(client.delete("plugins/trial"))["ok"]
        assert not ok(client.get("plugins/installed"))
        assert not list(sources.glob(".chatcoder-snapshot-*"))
        assert not list(skills.glob(".chatcoder-snapshot-*"))
    assert requests and all(code==200 for _,code in requests)
    print(side,"smart HTTP read: plugin install, import, version update, uninstall;",len(requests),"requests")
    if not rust:
        return
    before=len(requests)
    os.environ.update(CHATCODER_ADDON_GIT_MIRROR=str(repo),CHATCODER_ADDON_GIT_REVISION="0"*40)
    with backend("bad-revision") as client:
        assert client.post(route,json={"repo_url":url}).status_code==409
    os.environ["CHATCODER_ADDON_GIT_REVISION"]=rev
    # 离线镜像只取固定提交，不带入工作区临时编辑。
    (repo/"plugin.json").write_text("not the registered version",encoding="utf8")
    with backend("mirror") as client:
        assert ok(client.post(route,json={"repo_url":url}))["name"]=="trial"
        assert ok(client.delete("plugins/trial"))["ok"]
    with backend("readonly",writable=False) as client:
        assert client.post(route,json={"repo_url":url}).status_code==403
        assert client.post(sync_path).status_code==403
    assert len(requests)==before and not list(sources.glob(".chatcoder-snapshot-*"))
    print("offline mirror, revision, ordinary HTTP scope, modified cache and read-only guards passed")


if __name__=="__main__":
    revise("版本一",initial=True)
    with qa.start("fresh",{},[exe,"--init-empty"],db):
        pass
    with ThreadingHTTPServer(("127.0.0.1",0),Registry) as server:
        server.git,server.repo,server.requests=git,repo,requests
        address=f"http://127.0.0.1:{server.server_port}/catalog.git"
        os.environ.update(CHATCODER_ADDON_PLUGIN_ROOT=str(plugins),CHATCODER_SKILL_REPO_DIR=str(skills),
                          CHATCODER_ADDON_SOURCE_ROOT=str(sources),CHATCODER_ADDON_GIT_LOOPBACK="1",
                          CHATCODER_ADDON_GIT_URL=address,GIT_CONFIG_NOSYSTEM="1",GIT_TERMINAL_PROMPT="0")
        worker=Thread(target=server.serve_forever,daemon=True)
        worker.start()
        try:
            check(address)
        finally:
            server.shutdown()
            worker.join(4)
    (home/"out.json").write_text(json.dumps(results),encoding="utf8")
