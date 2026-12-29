"""一次性从本仓产品自身的本地化预览模板同步静态资源；Rust 构建、运行均不依赖 Python。"""
from pathlib import Path
import json
import subprocess
import sys
import runpy
import tempfile

HERE = Path(__file__).resolve().parents[1]
TARGET = HERE.parent / "server-rs" / "assets" / "member-preview.json"


def emit():
    from app.orchestration.agent_team import Member
    from app.orchestration.context_manager import subagent_prompt_preview

    data = {}
    for mode in ("readonly", "agent"):
        marker = "__chatcoder_member_text__"
        spec = subagent_prompt_preview(Member(1, "qa", "qa", "", mode, prompt=marker))
        for key, template in spec["preview"].items():
            assert template.count(marker) == 1
            spec["preview"][key] = template.split(marker)
        del spec["system_prompt"]
        data[mode] = spec
    Path("member-preview.json").write_text(json.dumps(data, ensure_ascii=False, indent=2) + "\n", encoding="utf8")


def main():
    common = runpy.run_path(str(HERE / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-member-preview-") as scratch:
        root = Path(scratch)
        common["source"](root, False)
        subprocess.run([sys.executable, "-B", str(Path(__file__).resolve()), "--emit"],
                       env=common["isolated_env"](root), cwd=root / "server", check=True, timeout=45)
        content = (root / "server" / "member-preview.json").read_bytes()
        if "--check" in sys.argv:
            if TARGET.read_bytes() != content:
                raise SystemExit("预览模板变更，请重新执行本脚本并跑合成差分")
        else:
            TARGET.parent.mkdir(exist_ok=True)
            TARGET.write_bytes(content)
        print("模板校验完成，字节数：", len(content))


if __name__ == "__main__":
    if sys.argv[1:] == ["--emit"]:
        emit()
    else:
        main()
