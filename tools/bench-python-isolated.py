"""plan-20261216-rust：仅用独立合成数据库测 Python 原版和候选；不要直接运行子脚本。"""
import io
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import zipfile

ROOT = Path(__file__).resolve().parents[1]
BASE = "e24114a6d85060fd9636c0479132807f63c35a0c"


def source(target: Path, reference: bool):
    if reference:
        contents = subprocess.check_output(["git", "archive", "--format=zip", BASE, "server/app"], cwd=ROOT)
        with zipfile.ZipFile(io.BytesIO(contents)) as archive:
            archive.extractall(target)
    else:
        shutil.copytree(ROOT/"server/app", target/"server/app",
                        ignore=lambda d, names: [name for name in names
                        if not (Path(d)/name).is_dir() and Path(name).suffix not in (".py",".json",".sql",".toml",".html",".css",".md",".txt",".yml",".yaml",".ts",".js",".mjs",".cjs")] + ["__pycache__"])


def isolated_env(folder: Path) -> dict:
    env = {k:v for k,v in os.environ.items() if k.upper() in
           ("PATH","PATHEXT","SYSTEMROOT","WINDIR","SYSTEMDRIVE","COMSPEC","NUMBER_OF_PROCESSORS","PROCESSOR_ARCHITECTURE","PROGRAMFILES","PROGRAMFILES(X86)","LANG","CHATCODER_QA_PROOF")}
    env.update(PYTHONPATH=str(folder/"server"), HOME=str(folder/"profile"), USERPROFILE=str(folder/"profile"),
               PYTHONNOUSERSITE="1", TEMP=str(folder), TMP=str(folder), TMPDIR=str(folder),
               APPDATA=str(folder/"roaming"), LOCALAPPDATA=str(folder/"local"), PYTHONUTF8="1",
               DATABASE_URL="sqlite+aiosqlite:///./qa_bench.db", DEBUG="false",
               WORKSPACE_ROOT=str(folder/"workspace"), UPLOADS_DIR=str(folder/"uploads"),
               GIT_CONFIG_NOSYSTEM="1",GIT_CONFIG_GLOBAL=os.devnull,
               CHATCODER_MICROAPP_EXT_ROOT=str(folder/"microapps"))
    return env


def main():
    root = Path(tempfile.mkdtemp(prefix="chatcoder-synthetic-")).resolve()
    print("合成测试与输出目录：", root, flush=True)
    qa = ROOT/"tools/backend-qa"
    for lane in ("baseline","candidate"):
        folder = root/lane
        source(folder, lane == "baseline")
        with (folder/"control.log").open("wb") as log:
            subprocess.run([sys.executable, "-u", "-B", str(qa/"python_case.py")],
                           cwd=folder/"server", env=isolated_env(folder), check=True,
                           stdout=log, stderr=subprocess.STDOUT, timeout=1200)
    subprocess.run([sys.executable, "-B", str(qa/"render.py"), "candidate", str(root)], check=True)


if __name__=="__main__":
    main()
