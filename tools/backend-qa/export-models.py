"""同步仓库已包含的公共模型元数据，非实时供应商能力查询。"""
import ast
import json
from pathlib import Path
import sys

base=Path(__file__).resolve().parents[2]
source=base/"server/app/models/catalog.py"
dest=base/"server-rs/assets/model-catalog.json"

def main():
    module=ast.parse(source.read_text(encoding="utf-8-sig"))
    expr=next(f.value for f in module.body if isinstance(f,ast.AnnAssign) and f.target.id=="MODEL_CATALOG")
    meta=ast.literal_eval(expr)
    assert all(set(v)<={"context_window","multimodal","reasoning_efforts"} for v in meta.values())
    content=("{\n"+",\n".join("  "+json.dumps(k)+": "+json.dumps(v,ensure_ascii=False) for k,v in meta.items())+"\n}\n").encode("utf8")
    if "--check" in sys.argv:
        assert dest.read_bytes()==content,"模型目录需要重新同步"
    else:dest.write_bytes(content)
    print("本仓内置目录条数",len(meta))

if __name__=="__main__":main()
