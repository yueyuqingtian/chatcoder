"""Skill catalog size, response, working set and mixed-client checks on synthetic state only."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile


def main():
    p = argparse.ArgumentParser()
    p.add_argument("--exe", required=True, type=Path)
    p.add_argument("--rounds", type=int, default=20, choices=range(1, 31))
    p.add_argument("--groups", type=int, default=5, choices=range(1, 11))
    p.add_argument("--sizes", type=int, nargs="+", choices=[100, 1000, 10000], default=[100, 1000, 10000])
    p.add_argument("--baseline-exe", type=Path, help="compare two isolated native binaries instead of Python vs native")
    p.add_argument("--candidate-first", action="store_true", help="reverse two native runs to check for order bias")
    a = p.parse_args()
    if a.candidate_first and not a.baseline_exe:
        p.error("--candidate-first requires --baseline-exe")
    if a.sizes != sorted(set(a.sizes)):
        p.error("sizes must be strictly increasing")
    exe = a.exe.resolve(strict=True)
    tools = Path(__file__).resolve().parent
    common = runpy.run_path(str(tools / "bench-python-isolated.py"))
    with exe.open("rb") as f:
        original = sha256(f.read()).hexdigest()
    result = {"exe_sha256": original, "rounds": a.rounds, "groups": a.groups, "content_bytes": 512}
    baseline = a.baseline_exe.resolve(strict=True) if a.baseline_exe else None
    compare = "baseline" if baseline else "python"
    if baseline:
        result["baseline_sha256"] = sha256(baseline.read_bytes()).hexdigest()
    order = [compare, "rust"]
    if a.candidate_first:
        order.reverse()
    result["order"] = order
    for side in order:
        with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as folder:
            root = Path(folder).resolve() / "diff"
            if baseline:
                (root / "server").mkdir(parents=True)
            else:
                common["source"](root, False)
            selected = baseline if side == "baseline" else exe
            home = root / side
            home.mkdir()
            env = common["isolated_env"](root)
            env.update(USERPROFILE=str(home), HOME=str(home), DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db")
            subprocess.run([sys.executable, "-B", "-u", str(tools / "backend-qa/addon_scale.py"),
                            side, str(selected), str(a.rounds), str(a.groups), *map(str, a.sizes)],
                           cwd=root / "server", env=env, check=True, timeout=600)
            result[side] = json.loads((home / "scale.json").read_text(encoding="utf8"))
    for n in map(str, a.sizes):
        left, right = result[compare][n], result["rust"][n]
        assert left["sha256"] == right["sha256"], ("payload mismatch", n)
        assert left["writes"] == right["writes"] == a.groups * 2
    if baseline:
        assert sha256(baseline.read_bytes()).hexdigest() == result["baseline_sha256"]
    assert sha256(exe.read_bytes()).hexdigest() == original
    print("ADDON_SCALE_JSON=" + json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()