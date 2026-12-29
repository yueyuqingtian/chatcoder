"""仅从仓库源码同步权限面板中的内置模式和旧名映射，不读取用户自定义配置。"""
import ast
import json
from pathlib import Path
import sys

base=Path(__file__).resolve().parents[2]
source=base/"server/app/services/permission_profile_service.py"
dest=base/"server-rs/assets/permission-modes.json"

def main():
    module=ast.parse(source.read_text(encoding="utf8"))
    values={}
    def literal(n):
        if isinstance(n,ast.Name):return values[n.id]
        if isinstance(n,ast.Dict):return {literal(k):literal(v) for k,v in zip(n.keys,n.values)}
        if isinstance(n,(ast.List,ast.Tuple)):
            result=[]
            for item in n.elts:
                if isinstance(item,ast.Starred):result.extend(literal(item.value))
                else:result.append(literal(item))
            return result
        if isinstance(n,ast.BinOp) and isinstance(n.op,ast.Add):return literal(n.left)+literal(n.right)
        return ast.literal_eval(n)
    for node in module.body:
        if isinstance(node,ast.Assign):key=node.targets[0]
        elif isinstance(node,ast.AnnAssign):key=node.target
        else:continue
        if isinstance(key,ast.Name) and (key.id.endswith("_TOOLS") or key.id in ("BUILTIN_PROFILES","_LEGACY_NAMES","_READ_CORE","_BROWSER_READ","_DESKTOP_READ","_SUBAGENT","_WORKFLOW_READ")):
            values[key.id]=literal(node.value)
    modes=values["BUILTIN_PROFILES"]
    assert modes and all(m["builtin"] and m["kind"] in ("readonly","plan","full") for m in modes)
    body=(json.dumps({"modes":modes,"aliases":values["_LEGACY_NAMES"]},ensure_ascii=False,indent=2)+"\n").encode("utf8")
    if "--check" in sys.argv:
        assert dest.read_bytes()==body,"内置模式有变更，需重新生成"
    else:dest.write_bytes(body)
    print("内置模式数",len(modes),"旧名映射",len(values["_LEGACY_NAMES"]))

if __name__=="__main__":main()
