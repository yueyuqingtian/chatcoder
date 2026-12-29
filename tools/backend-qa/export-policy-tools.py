"""只在隔离仓库副本读取公开内置工具说明，不读取用户配置、调用工具或连接 MCP。"""
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

BASE=Path(__file__).resolve().parents[2]
DEST=BASE/"server-rs/assets/policy-tools.json"


def extract():
    root=Path.cwd().parent
    assert root.name.startswith("chatcoder-synthetic-") and Path.cwd().name=="server"
    from app.orchestration.tools.registry import tool_registry
    from app.orchestration.subagent_tools import SUBAGENT_TOOL_NAMES, SUBAGENT_TOOL_RISK, SUBAGENT_TOOL_SCHEMAS
    from app.orchestration.tools.mcp_wrapper import _READONLY_KEYWORDS
    from app.gateway.routers.exec_policy import _INTERNAL_TOOLS
    rows={}
    def add(name,risk,description,group):
        lines=(description or "").strip().splitlines()
        if name not in rows and name not in _INTERNAL_TOOLS:
            rows[name]=dict(name=name,risk_level=risk,description=lines[0][:80] if lines else "",group=group)
    for tool in tool_registry.all():
        add(tool.name,tool.risk_level,tool.description,"core")
    desc={s["function"]["name"]:s["function"].get("description") for s in SUBAGENT_TOOL_SCHEMAS}
    for name in sorted(SUBAGENT_TOOL_NAMES):
        add(name,SUBAGENT_TOOL_RISK.get(name,"medium"),desc.get(name),"subagent")
    (root/"catalog.json").write_text(json.dumps(dict(tools=list(rows.values()),keywords=sorted(_READONLY_KEYWORDS)),
        indent=2,ensure_ascii=False)+"\n",encoding="utf8",newline="\n")


def main():
    qa=runpy.run_path(str(BASE/"tools/bench-python-isolated.py"))
    root=Path(tempfile.mkdtemp(prefix="chatcoder-synthetic-")).resolve()
    qa["source"](root,False)
    subprocess.run([sys.executable,"-B",str(Path(__file__).resolve()),"--extract"],check=True,
        cwd=root/"server",env=qa["isolated_env"](root),timeout=60)
    data=(root/"catalog.json").read_bytes()
    assert len(data.splitlines())<800
    if "--check" in sys.argv:
        assert DEST.read_bytes()==data,"内置候选列表有变化，请检查并再生成"
    else:
        DEST.write_bytes(data)
    print("内置候选",len(json.loads(data)["tools"]))


if __name__=="__main__":
    extract() if "--extract" in sys.argv else main()
