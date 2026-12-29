"""plan-20261216-native-qa：仅合成 Windows Git 用户和仓库，验证只读 status 及回退。"""
import argparse
import json
import os
import runpy
import tempfile
from contextlib import ExitStack
from pathlib import Path
from time import perf_counter_ns

TOOLS = Path(__file__).resolve().parent
GIT = runpy.run_path(str(TOOLS / "bench-git-discovery.py"))
SUMMARY = runpy.run_path(str(TOOLS / "bench-message-batch.py"))["summary"]
DIGEST = runpy.run_path(str(TOOLS / "bench-native-package.py"))["digest"]


def read(client, key):
    started = perf_counter_ns()
    reply = client.get("git/" + key, params={"project_id": 1}).raise_for_status()
    ms = (perf_counter_ns() - started) / 1e6
    data = reply.json()
    assert b"ignored-by-qa.txt" not in reply.content
    if key == "repos":
        assert [r["rel"] for r in data] == ["", "apps/a", "apps/b", "nested"]
        assert all(row["branch"] == "qa-initial" for row in data)
    elif key == "status":
        assert data["branch"] == "qa-initial" and not data["clean"]
    elif key == "status-all":
        assert len(data["repos"]) == 4 and not data["clean"]
    else:
        assert len(data) == 4
    return data, ms


def metrics(client):
    meta = client.get("diagnostics/performance").raise_for_status().json()["git"]
    return meta["process_starts"], meta.get("direct_status_starts", 0)


def scenario(files, root, rounds, *, allow_fallback):
    env = GIT["LINK"]["COMMON"]["isolated_env"](root)
    env.update(GIT_ALLOW_PROTOCOL="", GIT_NO_LAZY_FETCH="1", GIT_TERMINAL_PROMPT="0")
    for name in ("profile", "roaming", "local", "workspace"):
        (root / name).mkdir()
    # 用户的分支名和忽略规则由合成 HOME 决定；不读取机器原有的 Git 用户配置。
    profile = root / "profile"
    (profile / ".gitconfig").write_text("[init]\n  defaultBranch = qa-initial\n"
                                        "[core]\n  excludesFile = ~/qa-ignore\n", encoding="utf8")
    (profile / "qa-ignore").write_text("ignored-by-qa.txt\n", encoding="utf8")
    env.pop("GIT_CONFIG_GLOBAL")
    repo = GIT["seed"](root, env)
    (repo / "ignored-by-qa.txt").write_text("excluded", encoding="ascii")
    (repo / "nested" / "ignored-by-qa.txt").write_text("excluded", encoding="ascii")
    with ExitStack() as stack:
        clients = []
        for i, exe in enumerate([*files, files[1]]):
            extra = {"CHATCODER_GIT_READER": "wrapper"} if i == 2 else {}
            client = stack.enter_context(GIT["launch"](exe, root / f"s{i}", {**env, **extra}))
            p = client.post("projects", json={"name": "qa", "path": str(repo)})
            assert p.raise_for_status().json()["id"] == 1
            clients.append(client)
        report = {}
        for name, each in [("repos", 4), ("status", 1), ("status-all", 4)]:
            initial = list(map(metrics, clients))
            first = [read(c, name) for c in clients]
            assert first[0][0] == first[1][0] == first[2][0]
            if name == "repos":
                assert first[0][0][-1]["changes"] == 1
            second = [[], []]
            for i in range(rounds):
                if i == rounds // 2:
                    sample = f"changed {name}.txt"
                    for path in (repo / sample, repo / "nested" / sample):
                        path.write_text("updated", encoding="ascii")
                pair = []
                for side in ((0, 1) if i % 2 == 0 else (1, 0)):
                    content, ms = read(clients[side], name)
                    pair.append(content)
                    second[side].append(ms)
                assert pair[0] == pair[1]
                if i >= rounds // 2:
                    assert pair[0] != first[0][0]
                if name == "repos":
                    assert pair[0][-1]["changes"] == 1 + int(i >= rounds // 2)
            final = list(map(metrics, clients))
            counts = [[f[0] - b[0], f[1] - b[1]] for f, b in zip(final, initial, strict=True)]
            expected = each * (rounds + 1)
            assert [x[0] for x in counts] == [expected, expected, each]
            assert counts[0][1] == counts[2][1] == 0
            assert counts[1][1] == expected or (allow_fallback and counts[1][1] == 0), counts
            report[name] = {"first": [round(ms, 3) for _, ms in first], "starts": counts,
                            "warm": [SUMMARY(times) for times in second]}
            print(name, report[name], flush=True)
    return report


def main():
    if not __debug__ or os.name != "nt":
        raise SystemExit("Windows 和启用断言的 Python 必需")
    p = argparse.ArgumentParser()
    p.add_argument("--baseline-exe", required=True, type=Path)
    p.add_argument("--exe", required=True, type=Path)
    p.add_argument("--rounds", type=int, default=20, choices=range(2, 101))
    p.add_argument("--allow-fallback", action="store_true")
    args = p.parse_args()
    files = [path.resolve(strict=True) for path in (args.baseline_exe, args.exe)]
    assert files[0] != files[1] and all(f.name == "chatcoder-server-rs.exe" for f in files)
    sha = [DIGEST(f) for f in files]
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-status-") as folder:
        root = Path(folder).resolve()
        assert root.name.startswith("chatcoder-synthetic-status-")
        report = scenario(files, root, args.rounds, allow_fallback=args.allow_fallback)
    assert sha == [DIGEST(f) for f in files]
    print("WIN_STATUS_JSON=" + json.dumps({"sha256": sha, "cases": report}, separators=(",", ":")))
    print("PASS: synthetic HOME, nested repos, external changes, forced wrapper, strong reads")


if __name__ == "__main__":
    main()
