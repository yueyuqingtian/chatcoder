"""从当前 Python 源码生成独立合成库；只对本进程启动的 127.0.0.1 随机端口发请求。"""
import argparse
import os
from pathlib import Path
import runpy
import subprocess
import sys
import tempfile
import time

TOOLS=Path(__file__).resolve().parent
common=runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
def main():
    cli=argparse.ArgumentParser()
    cli.add_argument("--exe",type=Path,default=Path(os.environ.get("CARGO_TARGET_DIR",TOOLS.parent/"server-rs/target"))/"release"/("chatcoder-server-rs.exe" if os.name=="nt" else "chatcoder-server-rs"))
    group=cli.add_mutually_exclusive_group()
    group.add_argument("--rounds",type=int,default=20)
    group.add_argument("--quick",action="store_true",help="保留全量用例与并发；跳过普通读热轮。不可用于性能排序。")
    cli.add_argument("--read-tail", action="store_true",
                     help="将首个成功 GET 的热样补到指定轮数，包括慢 Git、项目搜索及先写后读。")
    args=cli.parse_args()
    if args.read_tail and (args.quick or not 20 <= args.rounds <= 40):
        cli.error("--read-tail 仅用于 --rounds 20 至 40 的正式回归")
    start=time.perf_counter()
    exe=args.exe.resolve(strict=True)
    root=Path(tempfile.mkdtemp(prefix="chatcoder-synthetic-")).resolve()/"diff"
    common["source"](root,False)
    print("差分测试目录：",root,flush=True)
    env=common["isolated_env"](root)
    if args.read_tail:
        env.update(CHATCODER_QA_READ_TAIL="1", GIT_TERMINAL_PROMPT="0",
                   GIT_NO_LAZY_FETCH="1", GIT_ALLOW_PROTOCOL="file",
                   HTTP_PROXY="http://127.0.0.1:1", HTTPS_PROXY="http://127.0.0.1:1",
                   NO_PROXY="127.0.0.1,localhost")
    subprocess.run([sys.executable,"-B","-u",str(TOOLS/"backend-qa/differential.py"),str(exe),str(0 if args.quick else max(2,args.rounds))],cwd=root/"server",env=env,check=True,timeout=900)
    print('全链路差分耗时 (s)',round(time.perf_counter()-start,3),'快速模式',args.quick)
if __name__=="__main__":
    main()
