"""plan-20261217-kernel。隔离桌面账号请求与回执，只运行同目录的自制 CLI。"""
import argparse
from concurrent.futures import ThreadPoolExecutor
from contextlib import closing
from hashlib import sha256
import json
from pathlib import Path
import runpy
import secrets
import sqlite3
import subprocess
import time

service = runpy.run_path(str(Path(__file__).with_name("bench-key-vault.py")))["service"]
base = "collaboration/accounts"
start = base+"/login/start"


def fixture(out):
    src = out/"cli"/"src"
    src.mkdir(parents=True)
    (src/"main.rs").write_bytes(Path(__file__).with_name("fixtures").joinpath("codex-account.rs").read_bytes())
    manifest = src.parent/"Cargo.toml"
    manifest.write_text('[package]\nname="codex"\nversion="0.0.0"\nedition="2024"\n[dependencies]\nserde_json="1"\n',encoding="utf8")
    target = out/"fixture-build"
    subprocess.run(["cargo","build","--offline","--manifest-path",manifest,"--target-dir",target],check=True)
    return target/"debug"/"codex.exe"


def result(req,state,expected="completed"):
    url = base+"/login/"+state["login_id"]
    for _ in range(80):
        row = req("GET",url)
        assert row["login_id"] == state["login_id"] and row["provider"] == state["provider"]
        if row["status"] != "pending":
            assert row["status"] == expected,(row["status"],expected)
            return row.get("account")
        time.sleep(.05)
    raise AssertionError("等待授权超时")


def exercise(exe,out):
    cli = fixture(out)
    root = out/"profile"
    root.mkdir()
    checks = []
    secret = "synthetic-"+secrets.token_hex(24)
    env = dict(CHATCODER_CODEX_EXE=str(cli),CHATCODER_CODEX_SHA256="0"*64)
    audit = dict(checks=checks,secrets_to_check=(secret,"synthetic-hidden-value","synthetic-bad"),extra_env=env)
    data = dict(provider="codex",method="api_key",api_key=secret,label="本机测试",activate=True)
    device = dict(provider="codex",method="device",label="设备码")

    def mode(s):
        cli.with_suffix(".scenario").write_text(s,encoding="utf8")
    with service(root,exe,True,**audit) as req:
        assert not req("GET","health")["desktop_capabilities"]["codex_accounts"]
        req("POST",start,data,409)
    env["CHATCODER_CODEX_SHA256"] = sha256(cli.read_bytes()).hexdigest()
    with service(root,exe,False,**audit) as req:
        assert req("GET","health")["desktop_capabilities"]["codex_accounts"]
        req("POST",start,data,403,identity="0"*64)
        req("POST",start,dict(api_key=secret),422)
        req("POST",start,dict(data,command="bad"),422)
        req("POST",start,dict(data,method="device"),422)
        req("GET",base+"/login/unknown",expected=404)
        mode("wrong")
        assert result(req,req("POST",start,data),"failed") is None
        mode("host")
        req("POST",start,device,502)
        mode("deny")
        result(req,req("POST",start,device),"failed")
        mode("delay")
        pending = req("POST",start,dict(device,method="chatgpt"))
        assert pending["auth_url"].startswith("https://auth.openai.com/")
        url = base+"/login/"+pending["login_id"]
        assert req("GET",url)["status"] == "pending"
        assert req("POST",url+"/cancel",{}) is True
        result(req,pending,"cancelled")
        time.sleep(1.15)
        assert req("GET",base+"?snapshot=1")==[]
        mode("ok")
        a = result(req,req("POST",start,data))
        assert a["desktop_managed"] and a["is_active"] and not a["quota_supported"]
        assert sha256(secret.encode()).hexdigest() not in json.dumps(a)
        assert result(req,req("POST",start,data))["id"]==a["id"]
        path = base+"/"+str(a["id"])
        req("DELETE",path,expected=409)
        req("POST",path+"/refresh",{},409)
        login = req("POST",start,device)
        assert login["user_code"]=="SYNTHETIC" and login["verification_url"].startswith("https://auth.openai.com/")
        b = result(req,login)
        assert b["quota_supported"] and not b["is_active"] and b["email"]=="qa@example.invalid"
        other = base+"/"+str(b["id"])
        assert req("PATCH",other,{"label":"新名称"})["label"]=="新名称"
        req("POST",base+"/login/"+login["login_id"]+"/cancel",{},409)
    with service(root,exe,False,**audit) as req:
        assert len(req("GET",base+"?snapshot=1"))==2
        assert req("POST",other+"/activate",{})["is_active"]
        assert req("POST",other+"/refresh",{})["min_remaining_pct"]==8
        mode("empty")
        req("POST",other+"/refresh",{},502)
        current = req("GET",base+"?provider=codex&snapshot=1")
        assert current[0]["id"]==b["id"] and not current[1]["is_active"]
        assert current[0]["status"]=="low" and len(current[0]["buckets"])==2
        assert current[0]["label"]=="新名称" and current[0]["quota_last_success_at"]
        mode("delay")
        with ThreadPoolExecutor(max_workers=1) as pool:
            job = pool.submit(req,"POST",other+"/refresh",{},409)
            time.sleep(.2)
            assert req("POST",path+"/activate",{})["is_active"]
            assert req("DELETE",other) is True
            job.result()
        assert [r["id"] for r in req("GET",base+"?snapshot=1")]==[a["id"]]
    db = root/"chatcoder.sqlite3"
    with closing(sqlite3.connect(db.as_uri()+"?mode=ro",uri=True)) as c:
        records=c.execute("SELECT account_id,ciphertext FROM collaboration_account_secrets").fetchall()
        assert len(records)==1 and records[0][0]==a["id"] and len(records[0][1])>32
    for f in [*root.glob("chatcoder.sqlite3*"),out/"service.log"]:
        assert all(v.encode() not in f.read_bytes() for v in audit["secrets_to_check"])
    assert not list(root.glob("cc-codex-*")), "临时授权目录未回收"
    report = dict(checks=checks,server=sha256(exe.read_bytes()).hexdigest(),synthetic_cli=True,plaintext=False,temporary_dirs=0)
    (out/"report.json").write_text(json.dumps(report,indent=2),encoding="utf8")
    print("协作账号合成检查通过",len(checks))


if __name__=="__main__":
    parser=argparse.ArgumentParser()
    parser.add_argument("exe",type=Path)
    parser.add_argument("out",type=Path)
    args=parser.parse_args()
    if not __debug__:
        parser.error("必须启用断言")
    exercise(args.exe.resolve(strict=True),args.out.resolve())
