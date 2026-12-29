"""同步产品内置工作流清单。只解析本仓模板数据，不加载用户工作流或 Python 服务。"""
import json
from pathlib import Path
import runpy
import sys

ROOT = Path(__file__).resolve().parents[2]
ORIGIN = ROOT / "server/app/orchestration/workflow/presets.py"
TARGET = ROOT / "server-rs/assets/workflow-presets.json"

if __name__ == "__main__":
    source = runpy.run_path(str(ORIGIN))
    presets = source["list_presets"]()
    assert presets and len({item["key"] for item in presets}) == len(presets)
    assert all(item["source"] == "preset" for item in presets)
    text = "[\n" + ",\n".join("  " + json.dumps(v, ensure_ascii=False) for v in presets) + "\n]\n"
    content = text.encode("utf-8")
    if "--check" in sys.argv:
        if TARGET.read_bytes() != content:
            raise SystemExit("产品模板有变化，重新同步后再验证")
    else:
        TARGET.parent.mkdir(exist_ok=True)
        TARGET.write_bytes(content)
    print("预设：", len(presets), "字节：", len(content))
