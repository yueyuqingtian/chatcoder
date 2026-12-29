"""前端 2 联合验收证据。仅检查普通产物、固定测试、合成回执及阶段目录，不启动任何产品或测试进程。"""
from argparse import ArgumentParser
from datetime import datetime, timezone
from pathlib import Path
import json
import runpy

helpers = runpy.run_path(str(Path(__file__).with_name("catalog-gate.py")))
ROOT, TEST = helpers["REPO"], helpers["TEST"]
stamp, files_at = helpers["stamp"], helpers["files_at"]
digest, canonical, save = helpers["digest"], helpers["canonical"], helpers["save"]
INPUTS = (
    "frontend/tests/installed/catalog-proof.py",
    "frontend/tests/installed/ordinary_inventory.py",
    "frontend/tests/installed/catalog-live.browser.py",
    "frontend/tests/installed/cordis-package.cjs",
    "frontend/tests/installed/cordis-electron.cjs",
    "frontend/tests/design-support/ordinary-package.cjs",
    "frontend/tests/design-support/ordinary-vendor.cjs",
    "frontend/scripts/vendor-evidence.cjs",
    "frontend/tests/market/market-live.browser.py",
    "frontend/tests/market/micro-host.browser.py",
    "tools/backend-qa/addon_case.py",
    "tools/backend-qa/addon_cache_case.py",
    "tools/bench-python-isolated.py",
    "tools/cordis-runtime.cjs",
    "electron/vendor/NOTICE.md",
    "electron/vendor/package.json",
    "electron/vendor/package-lock.json",
    "electron/vendor/integrity.json",
    "package.json",
)


def read(p):
    return json.loads(p.read_text(encoding="utf8"))


def compare(records, rows):
    assert records == json.loads(canonical(rows)), "输入文件或结果指纹已变化"


def inputs(dist, expected):
    source = helpers["validate"](dist, expected)
    scripts = helpers["fixtures"](helpers["FULL"])
    extra = [stamp(ROOT / name, ROOT) for name in INPUTS]
    return dict(index=digest((dist / "index.html").read_bytes()), source=source,
                mandatory=scripts, extra=extra, artifacts=files_at(dist))


def validate_receipts(root, key, bridge, index, native):
    log = (root / (key + ".log")).read_text(encoding="utf-8-sig")
    assert log.splitlines()[0].lower().strip() == f"ordinary {index} native {native}"
    assert "Traceback" not in log
    field = "hashes" if bridge else "normalizedResponseHashes"
    samples = {}
    for view in ("vue", "legacy"):
        for side in ("python", "rust"):
            item = side + "-" + view
            samples[item] = read(root / key / (item + ".json"))
        left, right = [samples[side + "-" + view] for side in ("python", "rust")]
        assert left["writes"] == right["writes"] and len(left["writes"]) == 5
        assert left[field] and left[field] == right[field]
        for sample in (left, right):
            assert not sample["unrelated"]
            if not bridge:
                assert not sample["unexpected"] and len(sample["checks"]) >= 7 and all(sample["checks"].values())
                assert len(sample["readbacks"]) <= 11
            if bridge:
                assert not sample["blocked"]
                assert sample["mapping"]["plugin"] == ["plugin:edition", "paper-translation", "paper"]
                assert sample["mapping"]["conflict"][0] == "skill:proof-two"
    return {label: dict(writes=len(info["writes"]), reads=len(info["reads"] if bridge else info["readbacks"]),
                        hashes=digest(canonical(info[field]))) for label, info in samples.items()}


def close(root, before):
    folder = root / "catalog"
    verdict = read(folder / "result.json")
    assert verdict["index"] == before["index"]
    assert verdict["source"] == before["source"] and verdict["stable"] and not verdict["trial"]
    assert verdict["total"] == verdict["passed"] == len(helpers["FULL"])
    assert set(verdict["cases"]) == set(helpers["FULL"])
    for label, record in verdict["cases"].items():
        assert record["code"] == 0 and record["steps"] == list(helpers["FULL"][label])
        compare(record["results"], files_at(folder / label))
    compare(before["mandatory"], read(folder / "fixture-hashes.json"))
    compare(before["artifacts"], read(folder / "dist-hashes.json"))
    assert digest(canonical(before["mandatory"])) == verdict["fixtureHash"]
    assert digest(canonical(before["artifacts"])) == verdict["distHash"]
    for entry in ("artifact", "source"):
        assert before["source"][entry] == list(stamp(folder / (entry + ".json"), folder))
    for lane in ("old", "vue"):
        host = read(root / "extra/market/micro-host" / (lane + ".json"))
        assert host["wholeCard"] and not host["bad"]
        assert host["signals"] == ["begin", "begin", "show", "show", "show"]
    desktop = (root / "mini-asar.log").read_text(encoding="utf-8-sig")
    desc = json.loads(desktop.strip().splitlines()[-1])
    assert desc["passed"] and desc["hasCandidate"] is False and desc["index"] == verdict["index"]
    assert not desc["failures"] and not desc["blocked"] and desc["states"]
    link = desc["connector"]
    assert link["reviewed"] and link["created"] == link["bridges"] == link["viewerDetails"] == 1
    assert link["hostReads"] >= 10
    hosts = ("electron/desktop-plugins.cjs", "electron/cordis-host.cjs", "electron/cordis-install.cjs")
    assert desc["host"]["modules"] == {key: digest((ROOT / key).read_bytes()) for key in hosts}
    tests = {k: validate_receipts(root, k, v, verdict["index"], before["native"])
             for k, v in (("catalog-live", False), ("aliases", True))}
    extras = []
    for key in ("catalog-live", "aliases", "extra/market/micro-host"):
        extras.extend(stamp(root / key / row[0], root) for row in files_at(root / key))
    extras.extend(stamp(root / p, root) for p in (
        "mini-asar.log", "catalog-live.log", "aliases.log", "extra/market-micro-host.log",
        "catalog/result.json", "before.json",
    ))
    report = dict(ordinary=verdict["passed"], source=before["source"]["sourceHash"], index=before["index"],
                  files=len(before["artifacts"]), ordinaryFixtures=len(before["mandatory"]),
                  additionalFixtures=len(before["extra"]), tested=tests, evidence=extras,
                  desktop=desc, native=before["native"],
                  evidenceHash=digest(canonical(extras)), utc=datetime.now(timezone.utc).isoformat())
    save(root / "joined.json", report)
    print("verified", report["ordinary"], report["source"], report["index"], report["evidenceHash"])


if __name__ == "__main__":
    if not __debug__:
        raise RuntimeError("不能关闭断言")
    p = ArgumentParser()
    p.add_argument("action", choices=("begin", "verify"))
    p.add_argument("dist", type=Path)
    p.add_argument("out", type=Path)
    p.add_argument("--source-hash", required=True)
    p.add_argument("--native-sha", required=True)
    args = p.parse_args()
    dist, target = args.dist.resolve(), args.out.resolve()
    assert not target.is_relative_to(dist)
    frozen = inputs(dist, args.source_hash)
    assert len(bytes.fromhex(args.native_sha)) == 32
    frozen["native"] = args.native_sha.lower()
    if args.action == "begin":
        target.mkdir(parents=True, exist_ok=True)
        save(target / "before.json", frozen)
        print("ordinary", frozen["index"], "fixtures", len(frozen["mandatory"]), len(frozen["extra"]))
    else:
        before = read(target / "before.json")
        compare(before, frozen)
        close(target, before)
