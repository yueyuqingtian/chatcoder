"""高字号、模型名与窄工具区的普通版入口检查。固定离线夹具，不选择真实模型、不发送。
python -B -X utf8 frontend/tests/design/composer-gate.py DIST FRESH_OUT --full
"""
from pathlib import Path
import runpy


def make_gate():
    gate=runpy.run_path(str(Path(__file__).with_name("desktop-gate.py")))["make_gate"]()
    scenarios={
        "empty-large":("composer-budget","wide-type"),
        "model-large":("composer-model","extended-en"),
        "empty-base":("composer-budget","compact"),
        "model-base":("composer-model","normal-en"),
        "model-zh":("composer-model","extended-zh"),
    }
    gate.ALL={key:("design/"+path,"--shell","new","--topic",topic)
              for key,(path,topic) in scenarios.items()}
    gate.SMOKE={k:gate.ALL[k] for k in ("empty-large","model-large")}
    gate.FIXTURES=(
        "design/composer-gate.py","design/entry_matrix.py","design/first-task.browser.py",
        "design/desktop-gate.py","design-support/ordinary-gate.py",
        "workbench.browser.py","sessions.browser.py","market/market.browser.py",
    )
    return gate


if __name__=="__main__":
    raise SystemExit(make_gate().main())
