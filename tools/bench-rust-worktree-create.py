"""仅依赖显式 Rust 候选与受控合成仓库；不会访问已有数据库、用户 Git 配置或远程。"""
import argparse
from pathlib import Path
import json
import runpy
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", required=True, type=Path)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--retire", action="store_true", help="仅验证可恢复退役，禁止运行旧版强制移除")
    group.add_argument("--commit", action="store_true", help="在新建合成仓做合并前提交双端回归")
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as name:
        root = Path(name).resolve() / "diff"
        common["source"](root, False)
        results = []
        for side in (("rust",) if args.retire else ("python", "rust")):
            profile = root / side
            profile.mkdir()
            env = common["isolated_env"](root)
            env.update(HOME=str(profile), USERPROFILE=str(profile),
                       DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db",
                       CHATCODER_WORKTREE_DATABASE=str(root / "server" / (side + ".db")),
                       CHATCODER_WORKTREE_ROOT=str(profile / "repo"))
            case = "worktree_retire_case.py" if args.retire else "worktree_create_case.py"
            if args.commit:
                case = "worktree_commit_case.py"
            subprocess.run([sys.executable, "-B", "-u", str(TOOLS / "backend-qa" / case),
                            side, str(exe)], env=env, cwd=root / "server", check=True, timeout=160)
            if args.retire:
                return
            results.append(json.loads((profile / "out.json").read_text(encoding="utf-8")))
        a, b = results
        assert a["cases"] == b["cases"], [(x, y) for x, y in zip(a["cases"], b["cases"]) if x != y][:3]
        assert len(a["cases"]) >= 9
        print(json.dumps({"same":len(a["cases"]), "guards":b["extra"],"single_samples_ms":[a["ms"],b["ms"]]}))


if __name__ == "__main__":
    main()
