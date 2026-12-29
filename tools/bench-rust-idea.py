"""plan-20261216-85：只核验合成项目的编辑器断点和源码归属，不读取真实 IDEA 工程。"""
import argparse
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent


def main():
    cli = argparse.ArgumentParser()
    cli.add_argument("--exe", required=True, type=Path)
    cli.add_argument("--native", action="store_true")
    args = cli.parse_args()
    exe = args.exe.resolve(strict=True)
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as name:
        root = Path(name).resolve() / "diff"
        common["source"](root, False)
        for side in (["rust"] if args.native else ["python", "rust"]):
            profile = root / side
            profile.mkdir()
            env = common["isolated_env"](root)
            env.update(HOME=str(profile), USERPROFILE=str(profile),
                       DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db",
                       CHATCODER_IDEA_ROOT=str(profile / "project"),
                       CHATCODER_IDEA_DATABASE=str(root / "server" / (side + ".db")))
            subprocess.run([sys.executable, "-B", "-u", str(TOOLS / "backend-qa/idea_case.py"), side, str(exe)],
                           env=env, cwd=root / "server", check=True, timeout=120)


if __name__ == "__main__":
    main()
