"""空供应商→手动添加本地示例→返回原草稿→第一轮。所有数据只存在于内存，不使用任何密钥或真实服务。"""
from argparse import ArgumentParser
from pathlib import Path
from urllib.parse import urlsplit
import json, re, runpy

from playwright.sync_api import sync_playwright, expect

if not __debug__:raise SystemExit("验收依赖断言")
TESTS=Path(__file__).resolve().parents[1]
Catalog=runpy.run_path(str(TESTS/"models/fixture.py"))["Catalog"]
sample=runpy.run_path(str(TESTS/"sessions.browser.py"))
DRAFT="核对项目目录中的说明，概括两条重点。"
PROVIDER="本地离线示例"
MODEL="离线示例模型-01"
BASE="https://sample.invalid/v1"
PICK="/api/utils/pick-directory"
PROJECT="D:/synthetic/示例工程"


def button(host,name):
    return host.get_by_role("button",name=name,exact=True)


def run(browser,width,args):
    height=args.height or (760 if width<800 else 900)
    p=browser.new_page(viewport={"width":width,"height":height},
                       color_scheme="light",service_workers="block")
    catalog=Catalog(args.dist)
    catalog.providers=[]
    catalog.rows={}
    sessions,turns,errors,writes,projects=[],[],[],[],[]
    allowed={"/api/models","/api/providers","/api/sessions","/api/turns"}
    if args.fresh:allowed.update({PICK,"/api/projects"})
    result={"width":width,"height":height,"writes":writes,"views":{},"errors":errors}
    def route(r):
        req=r.request
        u=urlsplit(req.url)
        path=u.path
        if u.hostname!="local.ui":
            errors.append("external");return r.abort()
        if req.method=="GET":
            if args.fresh and path=="/api/projects":return r.fulfill(json=projects)
            if args.fresh and path=="/api/projects/73":return r.fulfill(json=projects[0])
            if path=="/api/models":
                return r.fulfill(json=[dict(row,provider_name=PROVIDER,provider_active=True) for row in catalog.rows.get(10,[])])
            if path=="/api/sessions":return r.fulfill(json=sessions)
            if path=="/api/sessions/1":return r.fulfill(json=sessions[0])
            if path.startswith("/api/turns/sessions/1"):
                if path.endswith("/messages/page"):
                    return r.fulfill(json=dict(items=[],context=[],has_before=False,has_after=False,
                        before_id=None,after_id=None,revision=1,boundary_turn_ids=[]))
                if path.endswith("/outline"):return r.fulfill(json=dict(items=[],revision=1))
                if path.endswith(("/1","/messages")):return r.fulfill(json=[])
            if path.startswith("/api/") and not path.startswith("/api/providers"):
                return r.fulfill(json=sample["fixture"](path))
            return catalog.route(r)
        if req.method!="POST" or path not in allowed:
            errors.append([req.method,path]);return r.abort()
        body=req.post_data_json
        if not isinstance(body,dict) or set(body)&{"api_key","password","token","token_ref"}:
            errors.append("unexpected fields");return r.abort()
        writes.append(path)
        if path==PICK:
            canceled=writes.count(PICK)==1
            return r.fulfill(json=dict(path=None if canceled else PROJECT,canceled=canceled,unsupported=False,reason=""))
        if path=="/api/projects":
            assert body["name"]=="示例工程" and body["path"]==PROJECT
            projects.append(dict(body,id=73,archived=False))
            return r.fulfill(json=projects[-1])
        if path=="/api/providers":
            assert body["name"]==PROVIDER and body["base_url"]==BASE
            return catalog.route(r)
        if path=="/api/models":
            assert body["provider_id"]==10 and body["name"]==MODEL
            return catalog.route(r)
        if path=="/api/sessions":
            sessions.append(dict(sample["sessions"][0],**body))
            return r.fulfill(json=sessions[-1])
        turns.append(body)
        return r.fulfill(json={"id":1,"session_id":1,"status":"running","started_at":sample["stamp"]})
    p.route(re.compile("^https?://"),route)
    p.route_web_socket(re.compile("^wss?://"),lambda _:None)
    p.on("pageerror",lambda e:errors.append(str(e)[:120]))
    p.set_default_timeout(12000)
    p.add_init_script("""localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({globalFontSize:18,language:'zh'}))""")
    def record(name,cta=None):
        p.mouse.move(2,2)
        p.wait_for_timeout(360)
        row=result["views"][name]=p.evaluate("""()=>({width:innerWidth,overflow:document.documentElement.scrollWidth-innerWidth,
            focus:document.activeElement.tagName})""")
        if cta is not None:
            geo="""e=>{
              const b=e.getBoundingClientRect();
              const hit=e.contains(document.elementFromPoint(b.left+b.width/2,b.top+b.height/2));
              return {hit,w:Math.round(b.width),h:Math.round(b.height),
                  inside:b.left>=-1&&b.right<=innerWidth+1&&b.top>=-1&&b.bottom<=innerHeight+1};
            }"""
            before=cta.evaluate(geo)
            row["immediate"]=before["hit"] and before["inside"]
            if not row["immediate"]:
                p.screenshot(path=str(args.out/f"{width}-{name}-before.png"))
                cta.scroll_into_view_if_needed()
            row.update(cta.evaluate(geo))
        if name in ("retry","ready","returned","folder","project"):
            row["oldToast"]=p.get_by_text("未能保存模型变更，请稍后重试。",exact=True).count()
        if name=="retry":
            row["feedback"]=model.get_by_role("alert").evaluate("""e=>{
                const b=e.getBoundingClientRect();
                return b.top>=0&&b.bottom<=innerHeight&&b.left>=0&&b.right<=innerWidth
                     &&e.contains(document.elementFromPoint((b.left+b.right)/2,(b.top+b.bottom)/2));
            }""")
        p.screenshot(path=str(args.out/f"{width}-{name}.png"))
        print(width,name,row,flush=True)
        assert row["overflow"]<=1 and (cta is None or row["inside"] and row["hit"]),row
    try:
        p.goto("https://local.ui/index.html",timeout=90000)
        field=p.locator(".wb-home .es-composer textarea").first
        field.wait_for(timeout=25000)
        start=p.locator(".wb-steps button[aria-current=step]")
        expect(start).to_contain_text("连接模型")
        field.fill(DRAFT)
        record("draft",start)
        start.click()
        models=p.locator(".wb-models")
        empty=button(models.locator(".wb-model-empty"),"添加供应商")
        empty.wait_for()
        record("empty",empty)
        empty.click()
        form=p.locator(".settings-modal-form")
        form.get_by_label("供应商名称",exact=True).fill(PROVIDER)
        form.get_by_placeholder("https://.../v1",exact=True).fill(BASE)
        submit=button(p,"创建")
        expect(submit).to_be_enabled()
        record("supplier",submit)
        submit.click()
        form.wait_for(state="hidden")
        expect(models.locator("[data-provider]")).to_have_count(1)
        add=button(models,"添加模型")
        add.wait_for()
        manage=button(models,"管理模型")
        record("connected",manage)
        manage.click()
        record("jump",add)
        assert result["views"]["jump"]["immediate"],result["views"]["jump"]
        add.click()
        model=p.locator(".wb-model-dialog")
        model.get_by_label("模型名称 / ID",exact=True).fill(MODEL)
        create=button(model,"创建")
        record("model",create)
        if args.retry:
            catalog.hold=("POST","/api/models")
            create.click()
            pending=model.locator("button").filter(has_text="创建")
            expect(pending).to_be_disabled()
            for _ in range(100):
                if catalog.pending:break
                p.wait_for_timeout(25)
            assert catalog.pending is not None and not catalog.rows[10]
            box=pending.bounding_box()
            p.mouse.click(box["x"]+box["width"]/2,box["y"]+box["height"]/2)
            p.keyboard.press("Escape")
            expect(model).to_be_visible()
            p.wait_for_timeout(120)
            assert writes==["/api/providers","/api/models"] and not catalog.rows[10]
            catalog.pending.fulfill(status=409,json={"detail":"合成模型名称冲突"})
            alert=model.get_by_role("alert")
            expect(alert).to_contain_text("未能保存")
            expect(model.get_by_label("模型名称 / ID",exact=True)).to_have_value(MODEL)
            expect(create).to_be_enabled()
            record("retry",create)
            result.update(retry=True,pendingBlocked=True)
        create.click()
        model.wait_for(state="hidden")
        expect(models.locator("[data-model]")).to_have_count(1)
        expect(models.locator("[data-model]")).to_contain_text(MODEL)
        back=button(p.locator(".nav-cluster"),"退出设置")
        record("ready",back)
        back.click()
        expect(field).to_have_value(DRAFT)
        expect(field).to_be_focused()
        expect(start).to_contain_text("添加项目" if args.fresh else "描述任务")
        saved=["/api/providers","/api/models"]+(["/api/models"] if args.retry else [])
        assert writes==saved and len(catalog.rows[10])==1
        record("returned",field)
        if args.fresh:
            start.click()
            dlg=p.locator(".pd-dialog")
            pick=dlg.locator(".pd-drop")
            pick.wait_for()
            record("folder",pick)
            pick.click()
            expect(pick).to_be_enabled()
            expect(dlg.get_by_label("项目名称",exact=True)).to_have_value("")
            assert writes==saved+[PICK] and not projects
            pick.click()
            expect(dlg.get_by_label("项目名称",exact=True)).to_have_value("示例工程")
            idx=dlg.get_by_role("switch",name="建立项目索引",exact=True)
            expect(idx).to_be_checked()
            idx.click()
            expect(idx).not_to_be_checked()
            build=button(dlg,"创建")
            record("project",build)
            build.click()
            dlg.wait_for(state="hidden")
            expect(start).to_contain_text("描述任务")
            expect(field).to_have_value(DRAFT)
            saved=saved+[PICK,PICK,"/api/projects"]
            assert writes==saved and len(projects)==1
            record("workspace",start)
            start.click()
            expect(field).to_be_focused()
            result.update(fresh=True,pickCanceled=True,project=73)
        field.press("Enter")
        p.locator(".chat-panel .message-flow-outer").first.wait_for()
        record("first")
        assert writes==saved+["/api/sessions","/api/turns"],writes
        assert len(turns)==len(sessions)==1
        assert sessions[0]["project_id"]==(73 if args.fresh else 1) and sessions[0]["model_id"]==9001
        assert turns[0]["model_id"]==9001 and turns[0]["content"]==DRAFT and turns[0]["session_id"]==1
        assert not errors and not catalog.errors and not catalog.blocked
        if args.retry:
            assert result["views"]["retry"]["feedback"],"错误信息不在当前可见区"
            assert not any(v.get("oldToast") for v in result["views"].values()),"同一保存失败重复通知或成功后仍报错"
        assert all(v["w"]>=24 and v["h"]>=24 for v in result["views"].values() if "hit" in v)
        result.update(singleSend=True,draftKept=True,provider=10,model=9001)
    except Exception:
        p.screenshot(path=str(args.out/f"{width}-failure.png"))
        print(width,"recent",writes,"errors",errors[:3],flush=True)
        raise
    finally:
        p.close()
        (args.out/f"{width}.json").write_text(json.dumps(result,ensure_ascii=False,indent=2),encoding="utf8")


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("out",type=Path)
    cli.add_argument("--width",type=int,nargs="+",choices=(320,390,640,1390),default=[320,390,640,1390])
    cli.add_argument("--retry",action="store_true",help="首次保存先挂起，再返回冲突，验证不重发与保留输入")
    cli.add_argument("--fresh",action="store_true",help="项目也为空；模拟先取消再选择，不调用系统目录选择")
    cli.add_argument("--height",type=int,choices=(500,568,760,900),help="可选低窗诊断；默认按宽度选用 760 或 900")
    options=cli.parse_args()
    assert not options.out.exists() and (options.dist/"index.html").exists() and not (options.dist/"performance.html").exists()
    options.out.mkdir(parents=True)
    with sync_playwright() as pw:
        b=pw.chromium.launch(headless=True)
        for width in options.width:run(b,width,options)
        b.close()
