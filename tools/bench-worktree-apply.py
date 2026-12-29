"""Paired HTTP + Git tests: do not run the helper on an existing database or repository."""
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
    parser.add_argument("--rust-only", action="store_true")
    parser.add_argument("--forward-only", action="store_true")
    parser.add_argument("--advice", action="store_true", help="只测本机建议和干净批次进度，不发布")
    args = parser.parse_args()
    exe = args.exe.resolve(strict=True)
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    for direction in (["to_main"] if args.forward_only or args.advice else ["to_main", "from_main", "delete"]):
        with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as name:
            root = Path(name).resolve() / "diff"
            common["source"](root, False)
            results = []
            for side in (["rust"] if args.rust_only else ["python", "rust"]):
                profile = root / side
                profile.mkdir()
                env = common["isolated_env"](root)
                env.update(HOME=str(profile), USERPROFILE=str(profile),
                           DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db",
                           CHATCODER_WORKTREE_DATABASE=str(root / "server" / (side + ".db")),
                           CHATCODER_WORKTREE_ROOT=str(profile / "repo"),
                           CHATCODER_WORKTREE_MERGE="1", GIT_TERMINAL_PROMPT="0", GIT_ALLOW_PROTOCOL="")
                case = "worktree_apply_case.py"
                if args.advice:
                    env["CHATCODER_WORKTREE_SUGGEST"] = "1"
                    case = "merge_advice_case.py"
                subprocess.run([sys.executable, "-B", "-u", str(TOOLS / "backend-qa" / case),
                                side, str(exe), direction], env=env, cwd=root / "server", check=True, timeout=300)
                results.append(json.loads((profile / "out.json").read_text(encoding="utf-8")))
            if not args.rust_only:
                a, b = results
                assert a == b, [(x,y) for x,y in zip(a,b) if x!=y][:3]
            print(direction, len(results[0]), "assertions matched" if not args.rust_only else "native checks")


if __name__=="__main__":
    main()
