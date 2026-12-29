"""历史反例入口：普通 1390→320 缩放后在 149d 首次点置顶引发父层横移。"""
import runpy,sys
from pathlib import Path

if __name__=="__main__":
    if "--before" not in sys.argv:sys.argv.append("--before")
    runpy.run_path(str(Path(__file__).with_name("native-rooms.browser.py")),run_name="__main__")
