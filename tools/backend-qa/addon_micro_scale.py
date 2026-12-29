"""Synthetic manifests only. Invoked from tools/bench-addon-micro.py in an isolated cwd."""
from concurrent.futures import ThreadPoolExecutor
import json
import math
import os
from pathlib import Path
import statistics
import sys
import threading
import time

import httpx

from differential import baseline_server, HERE, ROOT, start

INNER, OUTER = ROOT / "inner", ROOT / "outer"
PLAIN, EXT = "/api/microapps", "/api/microapps-ext"
VERSIONS = ("1.2.0", "1.10.0")


def key(i):
    return f"demo-{i:04d}"


def write(path, item):
    path.write_bytes((json.dumps(item, ensure_ascii=False, indent=2).replace("\n", "\r\n") + "\r\n").encode("utf8"))


def seed(i):
    app = key(i)
    for version in VERSIONS:
        folder = INNER / app / version
        folder.mkdir(parents=True)
        manifest = dict(appId=app, name=f"工具 {i}", version=version,
                        description="Paper collection" if i == 1 else "Ledger",
                        entry="note.txt", methods=[dict(name="preview", description="example")],
                        permissions=[], runtime=dict(vendors=[dict(name="metadata", version="1.0.0")]))
        write(folder / "manifest.json", manifest)
        write(folder / ".origin.json", dict(source="local", display="离线"))
        (folder / "note.txt").write_bytes(b"metadata only")
    folder = OUTER / app
    folder.mkdir(parents=True)
    write(folder / "microapp.json", dict(id=app, name=f"移动 {i}", version="1.2.3", description="Book",
          frontend=dict(url="https://example.invalid/qa"), capabilities=dict(methods=["read", dict(name="preview")], path="/api")))


def normalize(item):
    # All fields are compared. Only the randomized temporary directory prefix differs.
    if isinstance(item, dict):
        return {k: normalize(v) for k, v in item.items()}
    if isinstance(item, list):
        return [normalize(v) for v in item]
    if isinstance(item, str) and item.startswith(str(ROOT) + os.sep):
        return "<root>" + item[len(str(ROOT)):]
    return item


def distribution(raw):
    return dict(n=len(raw), p50=round(statistics.median(raw), 3) if raw else None,
                p95=round(sorted(raw)[math.ceil(.95 * len(raw))-1], 3) if raw else None)


def exercise(client, sizes, rounds, groups):
    metrics, samples = {}, {}
    previous = 0
    for n in sizes:
        assert n in (10, 100, 500) and n > previous
        for index in range(previous + 1, n + 1):
            seed(index)
        previous = n
        prefix = f"n{n}:"
        paths = dict(inner=PLAIN, outer=EXT, no_match=PLAIN + "?q=absent", name_match=PLAIN + "?q=" + key(n),
                     text_match=PLAIN + "?q=PaPeR", inner_item=PLAIN + "/" + key(1), outer_item=EXT + "/" + key(1))
        raw = {}

        def get(tag, path, timed=False):
            times = []
            for _ in range(1 + (rounds if timed else 0)):
                t = time.perf_counter_ns()
                response = client.get(path)
                times.append((time.perf_counter_ns() - t) / 1e6)
                assert response.status_code == 200, (tag, response.status_code)
                assert raw.setdefault(tag, response.content) == response.content
            if timed:
                metrics[prefix + tag] = dict(size=len(raw[tag]), first=round(times[0], 3), **distribution(times[1:]))
            value = json.loads(raw[tag])
            samples[prefix + tag] = normalize(value)
            return value

        data = {tag: get(tag, path, True) for tag, path in paths.items()}
        for tag, root, field in (("inner", INNER, "appId"), ("outer", OUTER, "id")):
            assert data[tag]["root"] == str(root) and data[tag]["count"] == n
            assert [app[field] for app in data[tag]["apps"]] == [key(i) for i in range(1, n + 1)]
        assert data["no_match"]["count"] == 0
        assert data["name_match"]["apps"] == [data["inner"]["apps"][-1]]
        assert data["text_match"]["apps"] == [data["inner"]["apps"][0]]
        item = data["inner_item"]
        assert item["installedVersions"] == list(VERSIONS) and item["version"] == VERSIONS[-1]
        assert sum(v["sizeBytes"] for v in item["versions"]) == item["sizeBytes"]
        assert data["outer_item"]["ok"] and data["outer_item"]["methods"] == ["read", "preview"]

        if groups:
            statuses, elapsed = [], []
            tags = ["inner", "outer", "no_match", "text_match"]

            def request(tag):
                barrier.wait(timeout=10)
                t = time.perf_counter_ns()
                response = client.get(paths[tag])
                duration = (time.perf_counter_ns() - t) / 1e6
                assert response.status_code in (200, 503)
                if response.status_code == 200:
                    assert response.content == raw[tag]
                return response.status_code, duration

            with ThreadPoolExecutor(max_workers=4) as pool:
                for _ in range(groups):
                    barrier = threading.Barrier(4)
                    for status, duration in pool.map(request, tags):
                        statuses.append(status)
                        if status == 200:
                            elapsed.append(duration)
            assert 200 in statuses
            metrics[prefix + "mixed"] = dict(ok=statuses.count(200), busy=statuses.count(503), **distribution(elapsed))

        version_path = INNER / key(1) / VERSIONS[-1]
        note = version_path / "note.txt"
        prior = note.read_bytes()
        note.write_bytes(prior + b"abcde")
        assert get("size-change", paths["inner_item"])["sizeBytes"] == item["sizeBytes"] + 5
        note.write_bytes(prior)
        for tag, manifest in (("inner_item", version_path / "manifest.json"), ("outer_item", OUTER / key(1) / "microapp.json")):
            body = manifest.read_bytes()
            changed = json.loads(body)
            changed["name"] = "换名 1"
            write(manifest, changed)
            assert manifest.stat().st_size == len(body)
            assert get("rename-" + tag, paths[tag])["name"] == "换名 1"
            if tag == "inner_item":
                assert get("query-new", PLAIN + "?q=换名")["count"] == 1
            manifest.write_bytes(body)
            assert get("restored-" + tag, paths[tag]) == data[tag]
        print(n, "metadata entries per library verified", flush=True)
    return metrics, samples


def main():
    side, exe, rounds, groups, *sizes = sys.argv[1:]
    home = Path.home()
    assert home == ROOT / side and side in {"python", "baseline", "rust"}
    assert ROOT.parent.name.startswith("chatcoder-synthetic-")
    assert os.environ["DATABASE_URL"] == f"sqlite+aiosqlite:///./{side}.db"
    assert os.environ["CHATCODER_MICROAPP_ROOT"] == str(INNER) and not INNER.exists()
    assert os.environ["CHATCODER_MICROAPP_EXT_ROOT"] == str(OUTER) and not OUTER.exists()
    db = HERE / (side + ".db")
    assert not db.exists()
    with start("fresh", {}, [exe, "--init-empty"], db):
        pass
    cmd = [sys.executable, "-B", "-u", __file__, "serve"] if side == "python" else [exe]
    with start(side, {}, cmd, db) as url:
        with httpx.Client(base_url=url, trust_env=False, timeout=60) as client:
            out, samples = exercise(client, [int(s) for s in sizes], int(rounds), int(groups))
    (home / "summary.json").write_text(json.dumps(out), encoding="utf8")
    (home / "responses.json").write_text(json.dumps(samples, ensure_ascii=False), encoding="utf8")
    print(side, len(samples), "responses", flush=True)


if __name__ == "__main__":
    if sys.argv[1:] == ["serve"]:
        baseline_server()
    else:
        main()