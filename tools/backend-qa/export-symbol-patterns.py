"""从旧版仓库声明提取多语言匹配表，不执行旧版或项目文件。"""
import ast
import json
import sys
from pathlib import Path

base=Path(__file__).resolve().parents[2]
tree=ast.parse((base/"server/app/services/symbol_index_service.py").read_text(encoding="utf-8-sig"))
definition=next(n for n in tree.body if isinstance(n,ast.AnnAssign) and n.target.id=="_GENERIC_PATTERNS")
patterns=[]
for pair in definition.value.elts:
    kind,rule=pair.elts
    assert isinstance(rule,ast.Call) and len(rule.args)==2
    patterns.append([ast.literal_eval(kind),ast.literal_eval(rule.args[0])])
target=base/"server-rs/assets/symbol-patterns.json"
text=json.dumps(patterns,indent=2,ensure_ascii=False)+"\n"
if "--check" in sys.argv:
    assert text==target.read_text(encoding="utf8")
else:
    target.write_text(text,encoding="utf8",newline="\n")
print("symbol patterns:",len(patterns))
