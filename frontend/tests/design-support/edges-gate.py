"""普通版独立体验门禁：复用冻结脚本执行器，无临时 CSS、无 --before、无真实用户库。
python -B -X utf8 frontend/tests/design-support/edges-gate.py DIST NEW_OUT --full --jobs 2
"""
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import json

SET = "settings-edges"
CASES = {
    "fileKeys": ("file-retention", "--keyboard"),
    "modelLarge": (SET, "--lang", "en", "--dark", "--deep", "--gallery", "--band",
                   "--catalog", "1200", "--only", "models"),
    "shortWindow": (SET, "--lang", "en", "--short", "--legacy", "--gallery",
                    "--catalog", "6", "--only", "models"),
    "modelDark": (SET, "--lang", "en", "--dark", "--deep", "--legacy", "--gallery",
                  "--catalog", "6", "--only", "models"),
    "boundaries": (SET, "--lang", "zh", "--band", "--legacy", "--catalog", "6",
                   "--only", "models", "index", "policy", "collaboration"),
    "settingsZh": (SET, "--lang", "zh", "--legacy", "--deep", "--gallery"),
    "settingsEn": (SET, "--lang", "en", "--legacy", "--deep"),
}
SMOKE = ("fileKeys", "modelLarge", "shortWindow")
COUNTS = {"fileKeys":11, "modelLarge":22, "shortWindow":18, "modelDark":10, "boundaries":176,
          "settingsZh":255, "settingsEn":255}


def make_gate():
    path=Path(__file__).with_name("ordinary-gate.py")
    spec=spec_from_file_location("chatcoder_edges_cli",path)
    if not spec or not spec.loader:raise ImportError(path)
    gate=module_from_spec(spec)
    spec.loader.exec_module(gate)
    gate.ALL=CASES
    gate.SMOKE={name:CASES[name] for name in SMOKE}
    gate.FIXTURES=("design-support/edges-gate.py","design-support/ordinary-gate.py",
                   "sessions.browser.py","workbench.browser.py","sidebar.browser.py",
                   "settings-parity.browser.py","models/fixture.py","panels/panel_fixture.py")
    original=gate.evidence

    def bound(folder,log):
        result=original(folder,log)
        data=folder/("retention.json" if folder.name=="fileKeys" else "settings-edges.json")
        # 一律要求对应的最终记录；不完整则由外层门禁登记失败，原始日志仍留在目录中。
        values=json.loads(data.read_text(encoding="utf-8"))
        count=(len(values["rows"]) if folder.name=="fileKeys"
               else len(values["samples"])+len(values["subtabs"]))
        if count!=COUNTS[folder.name]:raise ValueError("实屏状态不完整")
        result["evidence"]=sha256((result["evidence"]+":"+gate.digest(data)).encode()).hexdigest()
        return result

    gate.evidence=bound
    return gate


if __name__=="__main__":
    raise SystemExit(make_gate().main())
