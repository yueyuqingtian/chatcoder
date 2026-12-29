"""Run the application code in a private profile with newly created disposable Git trees only."""
from __future__ import annotations

import argparse
from pathlib import Path
import runpy
import shutil
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent
ROOT = TOOLS.parent


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference", action="store_true", help="Run the two negative controls on e24114a6")
    parser.add_argument("--contracts", action="store_true", help="Also run all old worktree and multirepo tests")
    parser.add_argument("--boundaries", action="store_true", help="Exercise interruption and validation only")
    parser.add_argument("--legacy-apply", action="store_true", help="Recheck direct service callers and line endings")
    args = parser.parse_args()
    isolation = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as tmp:
        home = Path(tmp).resolve()
        isolation["source"](home, args.reference)
        cwd = home / "server"
        env = isolation["isolated_env"](home)
        for path in ["profile", "roaming", "local", "workspace", "uploads"]:
            (home / path).mkdir()
        env.update(PYTEST_DISABLE_PLUGIN_AUTOLOAD="1", GIT_ALLOW_PROTOCOL="",
                   GIT_TERMINAL_PROMPT="0", MERGE_TEST_HOME=str(home))
        tests = ["test_worktree_service.py", "test_git_multirepo.py", "test_worktree_ai_merge.py"]
        for name in tests:
            shutil.copyfile(ROOT / "server" / "tests" / name, cwd / name)
        shutil.copyfile(TOOLS / "backend-qa" / "merge_batch_case.py", cwd / "test_merge_batch.py")
        shutil.copyfile(TOOLS / "backend-qa" / "merge_guard_case.py", cwd / "test_merge_guard.py")
        suite = ["test_merge_batch.py"]
        if args.reference:
            suite.extend(["-k", "negative_control"])
        elif args.legacy_apply:
            suite = tests[:2] + ["-k", "merge_apply or merge_preserves or group_worktree_lifecycle or from_main"]
        elif args.boundaries:
            suite = ["test_merge_guard.py"]
        elif args.contracts:
            suite.extend(["test_merge_guard.py", *tests])
        command = [sys.executable, "-B", "-u", "-m", "pytest", "-q", "-p", "pytest_asyncio.plugin",
                   "-o", "asyncio_mode=auto", "--tb=short", "-p", "no:cacheprovider", *suite]
        raise SystemExit(subprocess.run(command, env=env, cwd=cwd, timeout=720).returncode)


if __name__ == "__main__":
    main()
