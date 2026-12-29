"""Microapp ASGI library benchmark, entirely in a new, data-only synthetic directory.

--reference expects an untouched 108 tree with the two recorded source digests.
With --reference, run A/B/B/A against the same generated files and compare every body.
No user libraries, application runtime or loopback socket required.
"""
import argparse
import asyncio
from hashlib import sha256
import json
from math import ceil
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
BASE = {
    "server/app/orchestration/tools/microapp.py": "34ed502ab72126a392bbc3a122d895d876d0db341bc9e1bdd681516477575f12",
    "server/app/gateway/routers/microapps.py": "63474de6001cfa81ca793127a107ac3a7d129bea2e70e6e05ebdd3fb7d555c3e",
}
CASES = {
    "detail": ("/api/microapps/box-017", 200),
    "absent": ("/api/microapps/missing", 404),
    "one_hit": ("/api/microapps?q=CANvas", 200),
    "no_hit": ("/api/microapps?q=not-found", 200),
    "all": ("/api/microapps", 200),
}
LIB_SIZE = 36


def library(root: Path):
    for n in range(LIB_SIZE):
        app_id = f"box-{n:03d}"
        for ver in ("1.0.2", "1.0.11", "2.0.0"):
            folder = root / app_id / ver
            folder.mkdir(parents=True)
            manifest = {"appId": app_id, "version": ver, "name": app_id,
                        "description": "Tiny canvas" if n == 17 else "Sample", "methods": []}
            text = json.dumps(manifest) if n != 17 or ver != "2.0.0" else "{"
            (folder / "manifest.json").write_text(text, encoding="utf8")
            (folder / "note.txt").write_text("资料" * 128, encoding="utf8")


def assert_reply(key, response):
    obj = response.json()
    if key == "detail":
        assert obj["appId"] == "box-017" and obj["version"] == "1.0.11"
        assert obj["installedVersions"] == ["1.0.2", "1.0.11", "2.0.0"]
        assert obj["sizeBytes"] == sum(item["sizeBytes"] for item in obj["versions"])
    elif key == "one_hit":
        assert obj["count"] == 1 and obj["apps"][0]["appId"] == "box-017"
    elif key == "no_hit":
        assert not obj["apps"] and obj["count"] == 0
    elif key == "all":
        assert obj["count"] == LIB_SIZE


async def measure(rounds):
    root = Path.cwd().resolve().parent
    assert root.name.startswith("chatcoder-synthetic-inventory-")
    assert Path.home() == root / "profile"
    assert not (root / "server/.env").exists()
    assert Path(os.environ["CHATCODER_MICROAPP_ROOT"]) == root / "library"
    reads = 0

    def guard(action, args):
        nonlocal reads
        if action in {"subprocess.Popen", "os.system", "socket.connect", "socket.bind", "socket.getaddrinfo"}:
            raise RuntimeError("inventory fixture only")
        if action == "open" and isinstance(args[0], str) and args[0].endswith("manifest.json"):
            reads += 1

    sys.addaudithook(guard)
    from fastapi import FastAPI
    import httpx
    from app.gateway.routers import microapps

    app = FastAPI()
    app.include_router(microapps.router, prefix="/api")
    result = {}
    async with httpx.AsyncClient(transport=httpx.ASGITransport(app=app), base_url="http://fixture") as client:
        for key, (url, code) in CASES.items():
            elapsed = []
            fingerprint = None
            baseline_reads = None
            for step in range(rounds + 1):
                reads = 0
                start = perf_counter_ns()
                reply = await client.get(url)
                took = (perf_counter_ns() - start) / 1e6
                assert reply.status_code == code, (key, reply.status_code)
                current = sha256(reply.content).hexdigest()
                if step:
                    assert current == fingerprint and reads == baseline_reads
                    elapsed.append(took)
                else:
                    fingerprint, baseline_reads = current, reads
                    assert_reply(key, reply)
            elapsed.sort()
            result[key] = {
                "body": fingerprint, "manifest_reads": baseline_reads,
                "p50_ms": round(elapsed[ceil(rounds * .50) - 1], 3),
                "p95_ms": round(elapsed[ceil(rounds * .95) - 1], 3),
            }
    assert not Path("qa_bench.db").exists()
    print("INVENTORY " + json.dumps(result), flush=True)


def run():
    parser = argparse.ArgumentParser()
    parser.add_argument("--reference", type=Path)
    parser.add_argument("--rounds", type=int, choices=(2, 20, 30), default=20)
    parser.add_argument("--child", action="store_true")
    args = parser.parse_args()
    if not __debug__:
        raise SystemExit("Assertions are required")
    if args.child:
        asyncio.run(measure(args.rounds))
        return
    common = runpy.run_path(str(TOOLS / "bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-inventory-") as temp:
        root = Path(temp).resolve()
        common["source"](root, False)
        for folder in ("profile", "uploads", "workspace", "roaming", "local"):
            (root / folder).mkdir()
        library(root / "library")
        env = common["isolated_env"](root)
        env.update(CHATCODER_USER_CONFIG=str(root / "preferences.json"),
                   CHATCODER_MICROAPP_ROOT=str(root / "library"),
                   CHATCODER_MICROAPP_EXT_ROOT=str(root / "external"))
        newer = {path: (root / path).read_bytes() for path in BASE}
        older = {}
        if args.reference:
            for path, digest in BASE.items():
                data = (args.reference / path).read_bytes()
                assert sha256(data).hexdigest() == digest, path
                older[path] = data
        results, response = [], None
        for phase in ("ABBA" if older else "B"):
            for path, data in (older if phase == "A" else newer).items():
                (root / path).write_bytes(data)
            proc = subprocess.run(
                [sys.executable, "-B", "-X", "utf8", "-u", str(Path(__file__).resolve()),
                 "--child", "--rounds", str(args.rounds)],
                cwd=root / "server", env=env, capture_output=True, timeout=300, stdin=subprocess.DEVNULL,
                creationflags=getattr(subprocess, "CREATE_NO_WINDOW", 0),
            )
            if proc.returncode:
                print(proc.stderr.decode("utf8", "replace")[-1400:].replace(str(root), "<fixture>"))
                raise AssertionError("microapp inventory failed")
            data = next(json.loads(line[10:]) for line in proc.stdout.splitlines() if line.startswith(b"INVENTORY "))
            body = {key: row.pop("body") for key, row in data.items()}
            response = response or body
            assert body == response
            if phase == "B":
                assert data["detail"]["manifest_reads"] == 3
                assert data["absent"]["manifest_reads"] == 0
                assert data["one_hit"]["manifest_reads"] == LIB_SIZE + 1
            results.append((phase, data))
            print(phase, json.dumps(data), flush=True)
        print("matched", len(results) * (args.rounds + 1) * len(CASES), "ASGI responses")


if __name__ == "__main__":
    run()
