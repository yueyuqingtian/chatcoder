"""Additional native-only checks on temporary checkpoint files and a synthetic SQLite DB."""
from concurrent.futures import ThreadPoolExecutor
import os
from pathlib import Path
import sqlite3
import time


def verify(client, profile: Path, db: Path):
    assert profile.name == "rust" and profile.parent.parent.name.startswith("chatcoder-synthetic-")
    assert db == profile.parent / "server/rust.db"
    assert Path(os.environ["CHATCODER_CHECKPOINT_GC_DATABASE"]) == db
    workspace = profile / "projects/fixture"
    main = workspace / ".chatcoder/checkpoints"
    route = "/api/diagnostics/checkpoints/cleanup"
    params = {"workspace": str(workspace)}
    nested = main / "session-901/901"
    nested.mkdir(parents=True)
    start = time.time() - 3600

    def fixture(name, stamp=start):
        path = nested / name
        path.write_text("temporary test only", encoding="utf-8")
        os.utime(path, (stamp, stamp))
        return path

    def cleanup():
        return client.post(route, params=params, timeout=40)

    def state(value):
        with sqlite3.connect(db) as conn:
            conn.execute("UPDATE turns SET status=? WHERE id=901", (value,))

    old = "20200101_121314_123_"
    survivor = main / (old + "keep.txt")
    original = fixture(old + "first.txt")
    busy = fixture(old + "locked.txt", start+1)
    state("running")
    assert cleanup().status_code == 409 and original.exists() and busy.exists()
    state("completed")
    if os.name == "nt":
        # First file staged, second cannot be renamed. The former must return to its original path.
        with busy.open("rb") as handle:
            response = cleanup()
            assert response.status_code == 503, response.text
            assert original.exists() and handle.read().startswith(b"temporary")
        assert not list((workspace / ".chatcoder").glob(".gc-*"))
    guards = [
        fixture("notes.txt"), fixture(old + "pending.tmp"),
        fixture(old + "recent.txt", time.time()),
        fixture(time.strftime("%Y%m%d_%H%M%S") + "_123_source-had-old-mtime.txt"),
    ]
    for number in range(512):
        fixture(f"{old}batch-{number:04d}.txt")
    previous = time.monotonic()
    writes = []
    with ThreadPoolExecutor(max_workers=1) as executor:
        future = executor.submit(cleanup)
        while not writes or not future.done():
            since = time.monotonic()
            reply = client.post("/api/skills/import-local", json={"path": str(profile / "imports/guide_one.md")})
            writes.append(round((time.monotonic() - since) * 1000, 2))
            assert reply.status_code == 200 and reply.json()["skipped"] == ["guide_one"], reply.text
            time.sleep(.012)
        response = future.result()
    assert response.status_code == 200, response.text
    counts = response.json()["results"][0]
    assert counts["deleted"] == counts["orphans"] == 514 and counts["kept"] == 5, counts
    assert all(path.is_file() for path in guards + [survivor])
    assert not original.exists() and not busy.exists()
    assert not list((workspace / ".chatcoder").glob(".gc-*"))
    print(f"GC synthetic: {counts['deleted']} retired, {counts['kept']} protected, "
          f"{len(writes)} concurrent write probes, slowest {max(writes)}ms, "
          f"{round((time.monotonic()-previous)*1000)}ms total, lock rollback={'verified' if os.name=='nt' else 'n/a'}")
