"""只抽取后端已有的离线精选目录，绝不启动网络或导入服务。"""
import ast
import json
import sys
from pathlib import Path

root=Path(__file__).resolve().parents[2]
source=root/"server/app/services/market_service.py"
wanted={"_PLUGIN_CATALOG":"plugin","_SKILL_CATALOG":"skill","_CONNECTOR_CATALOG":"connector",
        "CATEGORY_ORDER":"categories","MARKET_URL":"marketUrl"}
items={}
for stmt in ast.parse(source.read_text(encoding="utf-8-sig")).body:
    if not isinstance(stmt,(ast.Assign,ast.AnnAssign)):continue
    name=stmt.target if isinstance(stmt,ast.AnnAssign) else stmt.targets[0]
    if isinstance(name,ast.Name) and name.id in wanted:
        items[wanted[name.id]]=ast.literal_eval(stmt.value)
assert sorted(items)==sorted(wanted.values())
items["fallback"]=json.loads((root/"server/app/data/plugin_catalog.json").read_text(encoding="utf8"))["plugins"]
data="{\n"+",\n".join(" "+json.dumps(key)+": "+json.dumps(v,ensure_ascii=False) for key,v in items.items())+"\n}\n"
target=root/"server-rs/assets/market-bundled.json"
if "--check" in sys.argv:
    assert target.read_bytes()==data.encode("utf-8")
else:
    target.write_bytes(data.encode("utf8"))
print("分组：",[(k,len(v)) for k,v in items.items() if isinstance(v,list)])
