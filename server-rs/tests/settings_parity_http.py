"""设置插件 HTTP 回归。只启动指定候选和全新临时档案，不接入桌面用户数据。
运行：python server-rs/tests/settings_parity_http.py --server PATH_TO_RUST_BINARY
"""
import argparse
import ast
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager, closing
import hashlib
from http.client import HTTPConnection
import json
import os
from pathlib import Path
import queue
import subprocess
from tempfile import TemporaryDirectory
import threading

ROOT = Path(__file__).resolve().parents[2]
GLOBAL = "/api/settings/global"


def installed_fields(exe):
    """静态读取所选已安装版 PyInstaller 字节码；不导入其模块，不运行旧程序。"""
    import dis
    import types
    from PyInstaller.archive.readers import CArchiveReader
    base=schema()
    with exe.open("rb") as stream:
        sha=hashlib.file_digest(stream,"sha256").hexdigest()
    archive=CArchiveReader(str(exe)).open_embedded_archive("PYZ.pyz")
    unit=archive.extract("app.gateway.routers.settings")
    classes={obj.co_name:obj for obj in unit.co_consts if isinstance(obj,types.CodeType)}
    result={}
    for name in ("GlobalSettingsIn","GlobalSettingsOut"):
        ops=list(dis.get_instructions(classes[name]))
        keys={ops[i-1].argval for i,o in enumerate(ops)
              if i>0 and o.opname=="STORE_SUBSCR" and ops[i-1].opname=="LOAD_CONST"}
        assert keys==base[name], (name,sorted(keys^base[name]))
        result[name]=len(keys)
    return {"legacy_exe_sha256":sha,"model_fields":result,"legacy_started":False}

def schema():
    """对比公开字段，而不是把 Rust 自己的输出复制成黄金数据。"""
    src = ROOT / "server/app/gateway/routers/settings_models.py"
    classes = {
        cls.name: {node.target.id for node in cls.body if isinstance(node, ast.AnnAssign)}
        for cls in ast.parse(src.read_text(encoding="utf-8-sig")).body
        if isinstance(cls, ast.ClassDef)
    }
    chosen = json.loads((ROOT / "server-rs/assets/settings-schema.json").read_text(encoding="utf-8-sig"))
    assert set(chosen["defaults"]) == classes["GlobalSettingsOut"]
    assert set(chosen["types"]) == classes["GlobalSettingsIn"]
    return classes


@contextmanager
def serve(exe, directory, flag):
    # 不继承真仓库、代理、令牌、账号、供应商、用户档案及遥测等配置。
    env = {k: v for k, v in os.environ.items() if k.upper() in {
        "SYSTEMROOT", "WINDIR", "SYSTEMDRIVE", "COMSPEC", "PROCESSOR_ARCHITECTURE",
        "NUMBER_OF_PROCESSORS", "PROGRAMFILES", "PROGRAMFILES(X86)", "PATH", "PATHEXT"}}
    env.update({k: str(directory) for k in ("HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "TEMP", "TMP")})
    env.update(SERVER_PORT="0", CHATCODER_SQLITE=str(directory/"fixture.db"),
               CHATCODER_USER_CONFIG=str(directory/"fixture.json"), WORKSPACE_ROOT=str(directory/"workspace"),
               NO_PROXY="*", GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull)
    with (directory/"stderr.log").open("ab") as log:
        with subprocess.Popen([str(exe), *([flag] if flag else [])], cwd=directory, env=env,
                              stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=log,
                              creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0)) as p:
            try:
                q = queue.Queue()
                threading.Thread(target=lambda: q.put(p.stdout.readline()), daemon=True).start()
                raw = q.get(timeout=40)
                if not raw:
                    raise RuntimeError("本次隔离后端未启动: " + (directory/"stderr.log").read_text(errors="replace")[-600:])
                ready = json.loads(raw)
                assert ready["pid"] == p.pid and ready["engine"] == "rust"
                assert ready["writable"] is bool(flag)
                yield int(ready["port"])
            finally:
                if p.poll() is None:
                    p.terminate()
                try:
                    p.wait(timeout=8)
                except subprocess.TimeoutExpired:
                    p.kill()
                    p.wait(timeout=5)


def query(port, verb, path=GLOBAL, body=None):
    with closing(HTTPConnection("127.0.0.1", port, timeout=15)) as http:
        payload = None if body is None else json.dumps(body, ensure_ascii=False).encode()
        http.request(verb, path, body=payload, headers={"Content-Type":"application/json"})
        r = http.getresponse()
        return r.status, json.loads(r.read())


def local_pages(port, directory, success):
    """只验证隔离档案中的设置页数据及动作；不执行命令、同步目录、访问数据库或供应商。"""
    collection_paths = ["hooks", "mcp-servers", "exec-policy", "exec-policy/tools", "permission-profiles",
                        "memories", "providers", "models", "projects", "skills", "skills/repos",
                        "workflows/templates", "scheduled-tasks"]
    for path in collection_paths:
        assert isinstance(success(port, "GET", "/api/"+path), list), path
    shape_paths = {
        "memories/counts":{"all","project","session","global"},
        "settings/ai-rules":{"global_rules","workdir_rules","sources"},
        "usage/records":{"items","page","total","summary"}, "usage/stats":{"by_model","daily"},
        "symbol-index/workspaces":{"workspaces"}, "desktop/recipes":{"items","count"},
        "microapps":{"apps","count"}}
    for path, fields in shape_paths.items():
        assert fields <= success(port,"GET","/api/"+path).keys(), path
    # 编辑配置条目不等于实际执行 Hook；此处从头到尾保持关闭。
    hook="/api/hooks"
    row=success(port,"POST",hook,{"event":"pre_tool_use","enabled":False,"hook_type":"prompt",
                                 "prompt":"fixture only","command":"","matcher":"local_fixture"})
    hid=str(row["id"])
    changed=success(port,"PATCH",hook+"/"+hid,{"prompt":"edited","matcher":""})
    assert changed["enabled"] is False and changed["matcher"]=="" and changed["prompt"]=="edited"
    assert changed in success(port,"GET",hook)
    assert success(port,"DELETE",hook+"/"+hid)["ok"] is True
    assert query(port,"DELETE",hook+"/"+hid)[0]==404
    # 不连接数据库，仅核对本地项目配置、类型缺省端口、清单投影和策略边界。
    (directory/"project").mkdir()
    project=success(port,"POST","/api/projects",{"name":"Fixture A","path":str(directory/"project")})
    pid=project["id"]
    endpoint="/api/db/connections"
    policy="/api/db/policy"
    scoped="?project_id="+str(pid)
    assert query(port,"GET",endpoint)[0]==422 and query(port,"GET",policy)[0]==422
    cp=success(port,"GET",policy+scoped)
    assert cp=={"project_id":pid,"allow_read":True,"allow_write":False,"allow_ddl":False,
                "require_approval":True,"row_limit":200,"timeout_s":15}
    confirmed=success(port,"PUT",policy+scoped,{"row_limit":81})
    assert confirmed=={**cp,"row_limit":81} and success(port,"GET",policy+scoped)==confirmed
    assert success(port,"GET",endpoint+scoped)==[]
    cid=success(port,"POST",endpoint,{"project_id":pid,"name":" nonlive ","kind":"postgresql",
                                     "host":"example.invalid","is_active":False})["id"]
    pair=success(port,"GET",endpoint+scoped)
    assert len(pair)==1 and pair[0]["id"]==cid and pair[0]["port"]==5432
    assert pair[0]["name"]=="nonlive" and pair[0]["is_active"] is False and pair[0]["has_password"] is False
    assert "password" not in pair[0] and "password_enc" not in pair[0]
    assert success(port,"PATCH",endpoint+"/"+str(cid),{"name":"renamed"})["ok"]
    assert success(port,"GET",endpoint+scoped)[0]["name"]=="renamed"
    assert success(port,"DELETE",endpoint+"/"+str(cid))["ok"] and success(port,"GET",endpoint+scoped)==[]
    return len(collection_paths)+len(shape_paths)+2


def community_null(exe):
    """待合并的独立回归：缺字段保留，显式 null 清空；读回/重启一致，其他键不变。"""
    with TemporaryDirectory(prefix="chatcoder-repo-clear-") as name:
        d=Path(name)
        with serve(exe,d,"--init-empty") as port:
            def updated(body):
                s,v=query(port,"PUT",body=body)
                assert s==200
                return v
            configured=updated({"community_repo":"fixture/no-network"})
            assert configured["community_repo"]=="fixture/no-network"
            omitted=updated({"task_notify_mode":"off"})
            assert omitted["community_repo"]==configured["community_repo"]
            cleared=updated({"community_repo":None})
            read=query(port,"GET")[1]
            on_disk=json.loads((d/"fixture.json").read_bytes())
        with serve(exe,d,None) as port:
            reopened=query(port,"GET")[1]
        expected={**omitted,"community_repo":""}
        assert cleared==read==reopened==expected and on_disk["community_repo"]=="", (
            "null should clear only community_repo",{"receipt":cleared["community_repo"],
            "read":read["community_repo"],"disk":on_disk["community_repo"],"restart":reopened["community_repo"]})
    return {"explicit_null":"cleared","omitted":"preserved","restart":"verified"}

def run(exe):
    models = schema()
    def success(port, method, path=GLOBAL, body=None):
        status, obj = query(port, method, path, body)
        assert status == 200, (method, path, status)
        return obj
    with TemporaryDirectory(prefix="chatcoder-settings-parity-") as name:
        directory = Path(name)
        cfg = directory/"fixture.json"
        cfg.write_text('{"fixture_extension":{"revision":23}}', encoding="utf-8")
        with serve(exe, directory, "--init-empty") as port:
            local_reads = local_pages(port, directory, success)
            base = success(port, "GET")
            assert set(base) == models["GlobalSettingsOut"]
            shells = success(port, "GET", "/api/settings/terminal/options")["shells"]
            assert [row["value"] for row in shells] == ["auto", "pwsh", "powershell", "cmd", "git-bash"]
            assert shells[0]["available"] is True and all(type(row["available"]) is bool for row in shells)
            changes = {"terminal_font":"  Synthetic Font  ", "task_notify_mode":" OFF ",
                       "queue_message_mode":"immediate", "agent_retry_intervals":"1，3、2;-9;5000",
                       "context_sanitize_keywords":[" demo ", "DEMO", "two\twords", ""]}
            first = success(port,"PUT",body=changes)
            assert first["terminal_font"]=="Synthetic Font" and first["task_notify_mode"]=="off"
            assert first["agent_retry_intervals"]=="1,3,2" and first["queue_message_mode"]=="immediate"
            assert first["context_sanitize_keywords"]==["demo","two words"]
            # 单一请求中后面的非法值，不能让前面合法字段部分落盘。
            prev = cfg.read_bytes()
            assert query(port,"PUT",body={"language":"en","context_sanitize_keywords":[{}]})[0] == 422
            assert cfg.read_bytes()==prev and success(port,"GET")==first
            cleared=success(port,"PUT",body={"context_sanitize_keywords":[]})
            assert cleared["context_sanitize_keywords"]==[]
            defaults=success(port,"PUT",body={"context_sanitize_keywords":None})
            assert defaults["context_sanitize_keywords"]==base["default_context_sanitize_keywords"]
            invalid = success(port,"PUT",body={"auto_compact_threshold_ratio":1.5})
            assert invalid["auto_compact_threshold_ratio"]==base["auto_compact_threshold_ratio"]
            # 竞争保存不同的页面字段，最终读取不能丢失另一个写入。
            updates={"language":"en","terminal_font":"Concurrent Font","agent_max_output_tokens":128,
                     "workflow_max_parallel_nodes_per_flow":2}
            with ThreadPoolExecutor(max_workers=4) as pool:
                list(pool.map(lambda kv:success(port,"PUT",body=dict([kv])),updates.items()))
            snapshot=success(port,"GET")
            assert all(snapshot[k]==v for k,v in updates.items())
            assert json.loads(cfg.read_bytes())["fixture_extension"]=={"revision":23}
        with serve(exe,directory,None) as port:
            assert success(port,"GET")==snapshot
            prev=cfg.read_bytes()
            assert query(port,"PUT",body={"terminal_font":"should not persist"})[0]==403
            assert cfg.read_bytes()==prev and success(port,"GET")==snapshot
    return {"candidate_sha256":hashlib.sha256(exe.read_bytes()).hexdigest(),
            "local_read_routes":local_reads,"hook_and_db_crud":True,"input_fields":len(models["GlobalSettingsIn"]), "output_fields":len(models["GlobalSettingsOut"]),
            "groups":["route/schema","shell-options","normalization","invalid-atomicity","empty-vs-reset",
                      "invalid-range","concurrent-writes","unrelated-key","restart","read-only"],
            "scope":"Rust loopback HTTP, synthetic profile, repository legacy DTO; not an Electron or provider test"}


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("--server",required=True,type=Path)
    parser.add_argument("--community-null",action="store_true",help="仅测试待集成的旧版显式 null 关闭契约")
    parser.add_argument("--legacy-exe",type=Path,help="可选：静态检查原安装包内的 DTO，不启动。需当前 Python 与老包字节码一致及 PyInstaller。")
    args=parser.parse_args()
    if not __debug__:
        raise RuntimeError("assertions must be enabled")
    exe=args.server.resolve(strict=True)
    receipt=community_null(exe) if args.community_null else run(exe)
    if args.legacy_exe:
        receipt.update(installed_fields(args.legacy_exe.resolve(strict=True)))
    print(json.dumps(receipt,ensure_ascii=False))
