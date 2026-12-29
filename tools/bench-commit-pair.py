"""同一台机器、相同大小、相同内容的合成双树；ABBA 对照本机合并前提交。"""
import argparse
from hashlib import sha256
import json
from pathlib import Path
import runpy
import statistics
import subprocess
import sys
import tempfile

TOOLS = Path(__file__).resolve().parent


def one(exe,rounds):
    common=runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-") as folder:
        root=Path(folder).resolve()/"diff"
        common["source"](root,False)
        home=root/"rust"
        home.mkdir()
        env=common["isolated_env"](root)
        env.update(HOME=str(home),USERPROFILE=str(home),
                   DATABASE_URL="sqlite+aiosqlite:///./rust.db",
                   CHATCODER_WORKTREE_DATABASE=str(root/"server"/"rust.db"),
                   CHATCODER_WORKTREE_ROOT=str(home/"repo"),
                   CHATCODER_BENCH_COMMITS=str(rounds))
        subprocess.run([sys.executable,"-X","utf8","-B","-u",
                        str(TOOLS/"backend-qa"/"worktree_commit_case.py"),"rust",str(exe)],
                        cwd=root/"server", env=env, timeout=200+rounds*30, check=True)
        return json.loads((home/"out.json").read_bytes())


def main():
    cli=argparse.ArgumentParser()
    cli.add_argument("--before",type=Path,required=True)
    cli.add_argument("--after",type=Path,required=True)
    cli.add_argument("--rounds",type=int,default=3,choices=range(1,11))
    args=cli.parse_args()
    apps={"A":args.before.resolve(strict=True),"B":args.after.resolve(strict=True)}
    result={"sha256":{key:sha256(path.read_bytes()).hexdigest() for key,path in apps.items()},
            "order":"ABBA","rounds":args.rounds,"runs":[]}
    for key in result["order"]:
        sample=one(apps[key],args.rounds)
        if result["runs"]:
            assert sample["trees"]==result["runs"][0]["trees"]
        result["runs"].append({"side":key,**sample})
    for key in apps:
        selected=[s for s in result["runs"] if s["side"]==key]
        result[key]={name:statistics.median([v for row in selected for v in row[name]])
                     for name in ("write_ms","write_processes","empty_ms","empty_processes")}
    print(json.dumps(result,separators=(",",":")))


if __name__=="__main__":
    main()
