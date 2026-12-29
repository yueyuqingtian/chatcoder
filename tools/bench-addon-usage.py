"""Differential usage dashboard checks. Only isolated synthetic servers, no user database."""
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
    p.add_argument("--sizes", type=int, nargs="+", choices=[10000, 100000, 300000], default=[10000])
    p.add_argument("--rounds", type=int, default=1, choices=range(0, 21))
    p.add_argument("--activity", action="store_true", help="核对首页投影及其历史日总量")
    p.add_argument("--edge-only", action="store_true", help="date boundaries, changes and fallback only")
    p.add_argument("--order-cases", action="store_true", help="test tie ordering and provider fallback with/without time index")
    p.add_argument("--short-records", action="store_true", help="only first two record pages for one day at each size")
    p.add_argument("--extra-models", type=int, default=0, choices=[0, 100, 253, 254, 2000, 10000],
                   help="additional inactive, unreferenced model metadata for filtered-query planning")
    a = p.parse_args()
    if a.edge_only and a.short_records:
        p.error("--short-records needs at least one sample size")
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
    result = {"order": order, "exe_sha256": fingerprints, "rounds": a.rounds, "extra_models": a.extra_models}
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
            if a.activity:
                env["CHATCODER_QA_ACTIVITY"] = "1"
            env.update(USERPROFILE=str(home), HOME=str(home), DATABASE_URL=f"sqlite+aiosqlite:///./{side}.db")
            subprocess.run([sys.executable, "-B", "-u", str(root / "backend-qa/addon_usage.py"),
                            side, str(files.get(side, candidate)), str(a.rounds),
                            *(["--order-cases"] if a.order_cases else []),
                            *(["--short-records"] if a.short_records else []),
                            *([f"--extra-models={a.extra_models}"] if a.extra_models else []),
                            *([] if a.edge_only else map(str, a.sizes))],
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
    print("USAGE_JSON=" + json.dumps(result, separators=(",", ":")))
    print("PASS:", len(samples[ref]), "usage responses including post-commit changes")


if __name__ == "__main__":
    main()