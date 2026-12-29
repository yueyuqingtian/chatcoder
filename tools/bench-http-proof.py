"""按既有离线夹具跑一批测试，逐个收集宿主实际服务过的模板；失败的子流程不产出通过凭单。"""
import argparse
from hashlib import sha256
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
from uuid import uuid4

TOOLS = Path(__file__).resolve().parent
CASES = {
    "commit": ("rust-worktree-create", "--commit"),
    "retire": ("rust-worktree-create", "--retire"),
    "worktree": ("rust-worktree-create",),
    "apply": ("worktree-apply",),
    "advice": ("worktree-apply", "--advice"),
    "catalog": ("addon-catalog",),
    "sync": ("git-sync",),
    "idea": ("rust-idea",),
    "addon": ("addon-local", "--plugins", "--exports", "--market", "--diagnostics", "--scan", "--model-fixture"),
    "chat": ("rust-generation",),
    "rooms": ("rust-rooms",),
    "owners": ("role-replacement",),
    "steps": ("rust-step-retry",),
    "inputs": ("rust-inputs",),
    "programs": ("rust-workflows",),
    "uploads": ("rust-upload-turns",),
}
GENERATION = {"chat", "rooms", "steps", "inputs", "programs", "uploads"}


def run(key, source):
    temp = Path(tempfile.gettempdir()).resolve()
    folder = temp / ("chatcoder-proof-" + uuid4().hex)
    folder.mkdir()
    digest = sha256(source.read_bytes()).hexdigest()
    env = {**os.environ, "CHATCODER_QA_PROOF":folder.name}
    script, *args = CASES[key]
    if key in GENERATION:
        target = folder / "release"
        target.mkdir()
        shutil.copyfile(source, target/source.name)
        env["CARGO_TARGET_DIR"] = str(folder)
    else:
        args.extend(["--exe", str(source)])
    command = [sys.executable, "-I", "-X", "utf8", "-B", "-u", str(TOOLS/("bench-"+script+".py")), *args]
    subprocess.run(command, cwd=TOOLS.parent, env=env, check=True, timeout=1200)
    total, samples = {}, {}
    files = list(folder.glob("*.json"))
    assert files, "未采集到合成服务统计："+key
    for file in files:
        doc = json.loads(file.read_bytes())
        assert doc["exe"] == digest
        for route, sample in doc["timings"].items():
            assert doc["counts"][route][0] > 0
            samples.setdefault(route, []).append(sample)
        for route, row in doc["counts"].items():
            sums = total.setdefault(route,[0,0,0,0])
            for i, n in enumerate(row):
                sums[i] += n
    result = {"case":key,"script":script,"sha256":digest,"service_count":len(files),"routes":total,"samples":samples}
    report = folder/"proof.json"
    with report.open("x",encoding="utf8") as fp:
        json.dump(result, fp, ensure_ascii=False, indent=2)
    if key in GENERATION:
        copied = target/source.name
        assert copied.is_file() and not copied.is_symlink() and copied.resolve().parent == target
        assert sha256(copied.read_bytes()).hexdigest() == digest
        copied.unlink()
        target.rmdir()
    print("HTTP_PROOF",key,folder.name,len(total),flush=True)


def main():
    if not __debug__:
        raise SystemExit("请启用 Python 断言")
    cli = argparse.ArgumentParser()
    cli.add_argument("--exe",type=Path,required=True)
    cli.add_argument("cases",nargs="+",choices=CASES)
    args = cli.parse_args()
    exe = args.exe.resolve(strict=True)
    assert exe.name == ("chatcoder-server-rs.exe" if os.name=="nt" else "chatcoder-server-rs")
    for key in args.cases:
        run(key,exe)


if __name__=="__main__":
    main()
