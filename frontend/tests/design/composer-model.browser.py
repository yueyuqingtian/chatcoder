"""紧凑输入区：已配置长模型名与思考档位。仅合成 API，不激活外部模型，不发送。"""
from pathlib import Path
import re
import runpy
from entry_matrix import expect,run,shot,settle


HERE=Path(__file__).resolve().parent
draft=runpy.run_path(str(HERE/"composer-budget.browser.py"))
sample=runpy.run_path(str(HERE/"first-task.browser.py"))
model=dict(sample["model"],name="云帆 · Extended reasoning and code review · 长名称演示",
           reasoning_efforts=["low","medium","high"],has_api_key=False)


def api(c,method,path,query,request):
    if method!="GET":
        return None
    if path=="/api/models":
        return [model]
    if path=="/api/providers":
        return [sample["provider"]]
    if path=="/api/sessions":
        return [dict(row,model_id=model["id"]) for row in sample["api"](path)]
    if re.fullmatch(r"/api/sessions/\d+",path):
        return dict(sample["api"](path),model_id=model["id"])


def inspect(c,locale,font):
    draft["exercise"](c,locale,font)
    p=c.page
    toolbar=p.locator(".app-center .chat-panel-composer .cc-toolbar").first
    label=toolbar.locator(".cc-model-name")
    expect(label).to_have_text(model["name"])
    if not c.before:
        assert all(row["model"]>=48 for row in c.result.values())
    # 扩大后恢复名称宽度和思考档位。不能被某个窄档锁住。
    p.set_viewport_size(dict(width=1360,height=680))
    settle(p,480)
    live=toolbar.evaluate(draft["PROBE"])
    c.result["restored"]=live
    assert abs(live["model"]-c.result["1360"]["model"])<2
    expect(toolbar.locator(".cc-model-effort")).to_be_visible()
    shot(c,"restored")


if __name__=="__main__":
    run({
      "extended-en":(lambda c:inspect(c,"en",18),api),
      "normal-en":(lambda c:inspect(c,"en",14),api),
      "extended-zh":(lambda c:inspect(c,"zh",18),api),
    })
