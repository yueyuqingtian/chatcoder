"""新旧接口清册与桌面兼容入口：只在随机新建的空库记录模板计数，绝不转发真实请求。"""
import argparse
from collections import Counter
import csv
from hashlib import sha256
import json
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
BASE = TOOLS.parent
EXTRA = {("PATCH", "/api/exec-policy/{rule_id}")}


def registered():
    legacy = BASE/"server-rs"/"contracts.tsv"
    with legacy.open(encoding="utf8") as f:
        table = list(csv.DictReader(f,delimiter="\t"))
    result = {(r["method"],r["path"]):r["group"] for r in table}
    assert len(result) == len(table) == 406
    return result


def inspect(exe):
    import httpx
    sys.path.insert(0,str(TOOLS/"backend-qa"))
    import differential as qa
    assert Path.home().parent == qa.ROOT and qa.ROOT.parent.name.startswith("chatcoder-synthetic-")
    table = registered()
    http = {key for key in table if key[0] != "WS"}
    ws = set(table)-http
    data = json.loads(subprocess.check_output([str(exe),"--routes"],timeout=12))
    active = {(r["method"],r["path"]) for r in data["routes"]}
    extra = {(r["method"],r["path"]) for r in data["extensions"]}
    assert active <= set(table) and len(active) == data["registered"] == len(data["routes"])
    assert extra == EXTRA and len(ws) == 4 and ws <= active
    # 桌面标准分支显式使用旧服务；只验证入口条件，不启动已安装的桌面应用。
    runtime=(BASE/"electron"/"backend-runtime.cjs").read_text(encoding="utf8")
    assert 'const fixture = kind === "native-test";' in runtime
    assert 'fixture ? "chatcoder-server-rs.exe" : "chatcoder-server.exe"' in runtime

    os.environ["DATABASE_URL"] = "sqlite+aiosqlite:///./qa_bench.db"
    with qa.start("fresh",{},[str(exe),"--init-empty"],qa.SEED):
        pass
    with qa.start("python",{},[sys.executable,"-B","-u",qa.__file__,"serve"],qa.SEED) as url:
        with httpx.Client(base_url=url,trust_env=False,timeout=25) as c:
            observed = c.get("/openapi.json").raise_for_status().json()
            live = {(m.upper(),p) for p,verbs in observed["paths"].items() if p.startswith("/api/")
                    for m in verbs if m.lower() in ("get","post","patch","put","delete")}
            assert http <= live, sorted(http-live)
            assert not live-http-EXTRA,sorted(live-http-EXTRA)
            assert c.get("/api/git/sync/progress?op_id=fixture-none").raise_for_status().json() == {
                "phase":None, "percent":None}
            assert c.get("/api/sessions/99999/bg-processes").raise_for_status().json() == {"items":[]}
            assert c.post("/api/debug/breakpoints",json={"session_id":99999,"target":"web"}).raise_for_status().json() == {
                "ok":True, "breakpoints":[], "connected":False}
            assert c.get("/api/collaboration/accounts?snapshot=1").raise_for_status().json() == []
            missing=c.post("/api/db/connections/99999/test")
            assert missing.status_code == 404 and "连接不存在" in missing.text
    # 同一临时库中只有空记录，读后可由原生服务再次打开。
    with qa.start("readonly",{},[str(exe)],qa.SEED) as url:
        with httpx.Client(base_url=url,trust_env=False,timeout=12) as c:
            assert c.get("/api/collaboration/accounts?snapshot=1").raise_for_status().json() == []
            assert c.get("/api/projects").raise_for_status().json() == []
    pending=http-active
    print(json.dumps({
        "sha256":sha256(exe.read_bytes()).hexdigest(),
        "desktop_selection":"static: default Python; native-test separate",
        "legacy_openapi":len(live & http),"legacy_extra":len(live-http),
        "native_registered":len(active & http),"ws_registered":len(active & ws),
        "missing":len(pending),"by_group":dict(sorted(Counter(table[p] for p in pending).items())),
        "legacy_fixture":{"success":4,"missing_record":1},"native_readonly_restart":2,
    },ensure_ascii=False))


def main():
    cli=argparse.ArgumentParser()
    cli.add_argument("--exe",type=Path,required=True)
    cli.add_argument("--case",action="store_true")
    args=cli.parse_args()
    target=args.exe.resolve(strict=True)
    if args.case:
        inspect(target)
        return
    common=runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as folder:
        root=Path(folder).resolve()/"diff"
        common["source"](root,False)
        subprocess.run([sys.executable,"-X","utf8","-B","-u",str(Path(__file__).resolve()),"--exe",str(target),"--case"],
                       cwd=root/"server",env=common["isolated_env"](root),timeout=120,check=True)


if __name__=="__main__":
    main()
