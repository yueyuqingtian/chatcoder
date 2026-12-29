"""从仓库内置角色数据字面量导出，不导入应用、读取用户配置或执行提示文本。"""
import ast
from pathlib import Path
import json
import sys
base=Path(__file__).resolve().parents[2]
source=base/"server/app/services/collaboration/orchestrator.py"
nodes=ast.parse(source.read_text(encoding="utf8")).body
roles=ast.literal_eval(next(n.value for n in nodes if isinstance(n,ast.AnnAssign) and n.target.id=="BUILTIN_ROLES"))
assert len({r["key"] for r in roles})==len(roles)>0
out=base/"server-rs/assets/builtin-roles.json"
text=json.dumps(roles,ensure_ascii=False,indent=2)+"\n"
if "--check" in sys.argv:
    assert out.read_text(encoding="utf8")==text
else:
    out.write_text(text,encoding="utf8",newline="\n")
print("内置角色",len(roles))
