"""Read-only microapp catalogue comparison. Generated metadata only, never a runtime."""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile


def diff(a, b, loc=""):
    if isinstance(a, dict) and isinstance(b, dict):
        if a.keys() != b.keys():
            return [loc, sorted(a.keys() ^ b.keys())]
        for k in a:
            if a[k] != b[k]:
                return diff(a[k], b[k], loc + "." + k)
    elif isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            return [loc, "different lengths", len(a), len(b)]
        for i, (first, second) in enumerate(zip(a, b)):
            if first != second:
                return diff(first, second, loc + f"[{i}]")
    return [loc, str(a)[:80], str(b)[:80]]


def main():
    if not __debug__:
        raise SystemExit("assertions are required")
    p = argparse.ArgumentParser()
    p.add_argument("--exe", type=Path, required=True)
    p.add_argument("--baseline-exe", type=Path, help="compare older native instead of Python")
    p.add_argument("--candidate-first", action="store_true")
    p.add_argument("--sizes", type=int, nargs="+", choices=[10, 100, 500], default=[10])
    p.add_argument("--rounds", type=int, default=1, choices=range(0, 21))
    p.add_argument("--groups", type=int, choices=range(4), default=0, help="optional groups of four independent local reads")
    a = p.parse_args()
    if a.sizes != sorted(set(a.sizes)):
        p.error("sizes must be increasing")
    root = Path(__file__).resolve().parent
    common = runpy.run_path(str(root / "bench-python-isolated.py"))
    candidate = a.exe.resolve(strict=True)
    baseline = a.baseline_exe.resolve(strict=True) if a.baseline_exe else None
    ref = "baseline" if baseline else "python"
    order = ["rust", ref] if a.candidate_first else [ref, "rust"]
    files = {"rust": candidate}
    if baseline:
        files[ref] = baseline
    fingerprints = {k: sha256(v.read_bytes()).hexdigest() for k, v in files.items()}
    result = {"order": order, "exe_sha256": fingerprints, "rounds": a.rounds}
    samples = {}
    for side in order:
        with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as folder:
            target = Path(folder).resolve() / "diff"
            if side == "python":
                common["source"](target, False)
            else:
                (target / "server").mkdir(parents=True)
            home = target / side
            home.mkdir()
            env = common["isolated_env"](target)
            env.update(USERPROFILE=str(home), HOME=str(home), CHATCODER_MICROAPP_ROOT=str(target / "inner"),
                       CHATCODER_MICROAPP_EXT_ROOT=str(target / "outer"), DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db")
            subprocess.run([sys.executable, "-B", "-u", str(root / "backend-qa/addon_micro_scale.py"),
                            side, str(files.get(side, candidate)), str(a.rounds),
                            str(a.groups), *map(str, a.sizes)],
                           cwd=target / "server", env=env, check=True, timeout=900)
            result[side] = json.loads((home / "summary.json").read_text(encoding="utf8"))
            samples[side] = json.loads((home / "responses.json").read_text(encoding="utf8"))
    for k, v in files.items():
        assert fingerprints[k] == sha256(v.read_bytes()).hexdigest()
    assert samples[ref].keys() == samples["rust"].keys()
    mismatches = []
    for name, row in samples[ref].items():
        other = samples["rust"][name]
        if row != other:
            mismatches.append([name, diff(row, other)])
    assert not mismatches, mismatches[:5]
    print("MICRO_JSON=" + json.dumps(result, separators=(",", ":")))
    print("PASS:", len(samples[ref]), "metadata responses including edits and renames")


if __name__ == "__main__":
    main()