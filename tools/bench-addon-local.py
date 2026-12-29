"""Offline reference/candidate comparison. No production path, credentials or service."""
import argparse
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--exe", required=True, type=Path, help="ChatCoder native server binary")
    parser.add_argument("--plugins", action="store_true", help="include the isolated plugin metadata cycle")
    parser.add_argument("--diagnostics", action="store_true", help="include synthetic checkpoint GC and environment checks")
    parser.add_argument("--exports", action="store_true", help="include synced repo imports and project memory files")
    parser.add_argument("--gc-stress", action="store_true", help="extra Rust-only GC guards and contention fixtures")
    parser.add_argument("--rounds", type=int, default=0, help="fresh timing process: first + N independent hot samples (0 disables)")
    parser.add_argument("--scan", action="store_true", help="synthetic explicit export directories only")
    parser.add_argument("--market", action="store_true", help="synthetic offline cache and declared assets")
    parser.add_argument("--model-fixture", action="store_true", help="synthetic loopback model directory and ping")
    args = parser.parse_args()
    if not 0 <= args.rounds <= 50:
        parser.error("--rounds must be between 0 and 50")
    if args.rounds:
        args.plugins = args.diagnostics = args.exports = True
    if args.gc_stress and not args.diagnostics:
        parser.error("--gc-stress requires --diagnostics")
    executable = args.exe.resolve(strict=True)
    tools = Path(__file__).resolve().parent
    common = runpy.run_path(str(tools / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as name:
        root = Path(name).resolve() / "diff"
        common["source"](root, False)
        results = []
        for side in ("python", "rust"):
            profile = root / side
            profile.mkdir()
            env = common["isolated_env"](root)
            env.update(
                HOME=str(profile), USERPROFILE=str(profile),
                CHATCODER_ADDON_PLUGIN_ROOT=str(profile / ".chatcoder/plugins"),
                CHECK_ADDON_PROVIDER="1" if args.model_fixture else "0",
                CHECK_ADDON_MARKET="1" if args.market else "0",
                CHATCODER_MARKET_DIR=str(profile / "market"),
                CHATCODER_SKILLS_DIR=str(profile / "market-docs"),
                CHATCODER_COMMUNITY_PACKAGES=str(profile / "packages"),
                CHECK_ADDON_SCAN="1" if args.scan else "0",
                CHATCODER_ADDON_SCAN_ROOT=str(profile / "selected"),
                CHATCODER_ADDON_SCAN_CATALOG=json.dumps({
                    "skills": [{"source": "claude", "workspace": "fixture", "path": "fixture/.claude/skills"}],
                    "mcp": ["first.json", "second.json"],
                }),
                ADDON_TIMING_ROUNDS=str(args.rounds),
                CHECK_ADDON_STRESS="1" if args.gc_stress else "0",
                CHECK_ADDON_EXPORTS="1" if args.exports else "0",
                CHATCODER_SKILL_REPO_DIR=str(profile / "repos"),
                CHATCODER_MEMORY_WORKSPACE_ROOT=str(profile / "projects"),
                CHECK_ADDON_DIAGNOSTICS="1" if args.diagnostics else "0",
                CHATCODER_CHECKPOINT_ROOT=str(profile / "projects"),
                CHATCODER_CHECKPOINT_GC_DATABASE=str(root / "server" / (side + ".db")),
                CHECKPOINT_RETENTION_DAYS="14", CHECKPOINT_MAX_FILES="1", CHECKPOINT_MAX_MB="200",
                CHECK_ADDON_PLUGINS="1" if args.plugins else "0",
                CHATCODER_ADDON_SOURCE_ROOT=str(profile / "imports"),
                CHATCODER_MICROAPP_ROOT=str(profile / "library"),
                CHATCODER_COMMUNITY_REPO="offline/fixture",
                DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db",
            )
            subprocess.run(
                [sys.executable, "-B", "-u", str(tools / "backend-qa/addon_case.py"), side, str(executable)],
                cwd=root / "server", env=env, check=True, timeout=600 if args.rounds else 180,
            )
            results.append(json.loads((profile / "results.json").read_text(encoding="utf-8")))
        left, right = results
        assert len(left) == len(right), (len(left), len(right))
        diff = [(a, b) for a, b in zip(left, right) if a != b]
        if diff:
            print("First differences (synthetic only):", *diff[:4], sep="\n")
            raise AssertionError(f"{len(diff)}/{len(left)} mismatches")
        if args.rounds:
            timing = {s: json.loads((root / s / "timing.json").read_text(encoding="utf-8")) for s in ("python", "rust")}
            assert timing["python"].keys() == timing["rust"].keys()
            print("ADDON_TIMING_JSON=" + json.dumps(timing, separators=(",", ":")))
        print(f"PASS: {len(left)} matched HTTP responses/persistence checks; Rust-only guards passed.")


if __name__ == "__main__":
    main()
