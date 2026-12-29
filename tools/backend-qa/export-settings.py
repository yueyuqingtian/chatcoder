"""只在隔离目录读取源代码默认值；不装载宿主配置或 .env。"""
from pathlib import Path
import json, runpy, subprocess, sys, tempfile

tools=Path(__file__).resolve().parents[1]
target=tools.parent/"server-rs/assets/settings-schema.json"
helper=runpy.run_path(str(tools/"bench-python-isolated.py"))

def generate():
    from app.gateway.routers import settings as s
    # 只同步字段默认值、类型和允许值。可执行文件可用性由运行时重新判定。
    defaults=s._global_settings_out({}).model_dump(mode="json")
    defaults["ripgrep_source"]="none"
    for name in ("http_proxy","global_rules","collab_system_prompt","collab_codex_path","collab_agy_path"):
        assert not defaults.get(name),name
    assert all(":\\" not in str(value) and "Users/" not in str(value) for value in defaults.values())
    data={"defaults":defaults,"types":{},"bounds":{**s._WORKFLOW_INT_BOUNDS,**s._COLLAB_INT_BOUNDS},
          "sections":s._TOOL_CARD_SECTIONS}
    for key,info in s.GlobalSettingsIn.model_fields.items():
        kind=str(info.annotation).split(" |")[0]
        assert kind in ("str","int","float","bool","list[str]","dict[str, bool]","dict"),(key,kind)
        assert key in defaults,key
        data["types"][key]=kind
    Path("defaults.json").write_bytes((json.dumps(data,indent=2,ensure_ascii=False)+"\n").encode("utf8"))

def main():
    with tempfile.TemporaryDirectory(prefix="chatcoder-defaults-") as directory:
        root=Path(directory).resolve()
        helper["source"](root,False)
        env=helper["isolated_env"](root)
        subprocess.run([sys.executable,"-B",__file__,"--internal"],cwd=root/"server",env=env,check=True,timeout=90)
        data=(root/"server/defaults.json").read_bytes()
    if "--check" in sys.argv:
        assert target.read_bytes()==data,"配置模型需重新同步"
    else:
        target.write_bytes(data)
    meta=json.loads(data)
    print("默认值字段",len(meta["defaults"]),"输入字段",len(meta["types"]))

if __name__=="__main__":
    if "--internal" in sys.argv:
        assert Path.cwd().parent.name.startswith("chatcoder-defaults-")
        generate()
    else:main()
