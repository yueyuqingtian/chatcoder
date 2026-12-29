"""辅助校准：对固定差分驱动本次临时副本加最小采样，不注册新路由或改动 GC/数据库参数。"""
import hashlib
import json
from pathlib import Path
import os
import runpy
import shutil
import subprocess
import sys
import tempfile

TOOLS=Path(__file__).resolve().parent
HEADER='''
# Wall and client-thread CPU inside the standard HTTPX stopwatch. No pause is subtracted.
import gc
gc_seconds=0.
gc_start=0.
def paused(which, info):
    global gc_seconds,gc_start
    if which=="start":gc_start=time.perf_counter()
    else:gc_seconds+=time.perf_counter()-gc_start
gc.callbacks.append(paused)
'''
def sample(exe,sha):
    startup=runpy.run_path(str(TOOLS/"bench-python-isolated.py"))
    lane=Path(tempfile.mkdtemp(prefix="chatcoder-synthetic-")).resolve()/"diff"
    startup["source"](lane,False)
    source=lane.parent/"driver"
    src=source/"tools/backend-qa"
    src.mkdir(parents=True)
    for item in ["server-rs/contracts.tsv","server/tests/fixtures/preview-styles.xls"]:
        dest=source/item
        dest.parent.mkdir(parents=True)
        shutil.copyfile(TOOLS.parent/item,dest)
    for path in (TOOLS/"backend-qa").glob("*.py"):
        assert path.is_file() and not path.is_symlink()
        shutil.copyfile(path,src/path.name)
    driver=src/"differential.py"
    text=driver.read_text(encoding="utf-8")
    marker="                t=time.perf_counter()\n                r=await ac.request(method,path,json=body)\n                results.append(now(t))"
    assert text.count(marker)==1
    text=text.replace("\ndef now(start):",HEADER+"\ndef now(start):").replace(marker,
        """                cpu=time.thread_time()
                paused_at=gc_seconds
"""+marker+"""
                if results[-1] >= 70 or path == 'providers/reorder':
                    print("clock",label,len(rows),method,"reorder" if path=="providers/reorder" else "_",
                          r.status_code,results[-1],round((time.thread_time()-cpu)*1000,3),
                          round((gc_seconds-paused_at)*1000,3),flush=True)""")
    driver.write_bytes(text.encode("utf8"))
    env=startup["isolated_env"](lane)
    env.update(GIT_TERMINAL_PROMPT="0",GIT_NO_LAZY_FETCH="1",GIT_ALLOW_PROTOCOL="file",
               HTTP_PROXY="http://127.0.0.1:1",HTTPS_PROXY="http://127.0.0.1:1",NO_PROXY="127.0.0.1,localhost")
    run=subprocess.run([sys.executable,"-B","-u",driver,exe,"0"],cwd=lane/"server",env=env,capture_output=True,
                       timeout=260,creationflags=subprocess.CREATE_NO_WINDOW,stdin=subprocess.DEVNULL)
    if run.returncode:raise RuntimeError(run.stderr.decode("utf8","replace").replace(str(lane.parent),"<qa>")[-480:])
    result=json.loads((lane/"result.json").read_bytes())
    assert not result["issues"] and result["rounds"]==0
    samples=[s.split()[1:] for s in run.stdout.decode("utf8","replace").splitlines() if s.startswith("clock ")]
    assert len([s for s in samples if s[3]=="reorder" and s[2]=="POST"])==6
    print(json.dumps({"driver":hashlib.sha256(driver.read_bytes()).hexdigest(),"requests":result["total"],
                      "wallCpuGc":[s for s in samples if s[3]=="reorder" or float(s[-1])>50]}),flush=True)

if __name__=="__main__":
    exe=Path(sys.argv[1]).resolve(strict=True)
    assert exe.name=="chatcoder-server-rs.exe"
    sha=sys.argv[2]
    for _ in range(3):
        assert hashlib.sha256(exe.read_bytes()).hexdigest()==sha
        sample(exe,sha)
        assert hashlib.sha256(exe.read_bytes()).hexdigest()==sha
