"""plan-20261216-91：仅在随机隔离目录中启动本机 Git 声明式扩展配对测试。"""
import argparse
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--exe", type=Path, required=True)
    exe = cli.parse_args().exe.resolve(strict=True)
    common = runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as tmp:
        root = Path(tmp).resolve() / "diff"
        common["source"](root, False)
        records = []
        for side in ("python", "rust"):
            profile = root / side
            profile.mkdir()
            env = common["isolated_env"](root)
            env.update(HOME=str(profile),USERPROFILE=str(profile),DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db")
            subprocess.run([sys.executable,"-X","utf8","-u","-B",str(TOOLS/"backend-qa"/"addon_git_case.py"),
                            side,str(exe)],cwd=root/"server",env=env,check=True,timeout=180)
            records.append(json.loads((profile/"out.json").read_bytes()))
        assert records[0]==records[1], "插件清单或同步技能存在差异"
        print("paired: plugin receipt and two skill generations match")


if __name__=="__main__":
    main()
