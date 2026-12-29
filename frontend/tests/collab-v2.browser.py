"""plan-co2d-1 仅联调专用测试脚本创建的回环 Rust 服务和 Vue 构建产物。"""
from pathlib import Path
from urllib.parse import urlsplit, unquote
import os, sys, re
from playwright.sync_api import sync_playwright, expect
root=Path(__file__).resolve().parents[2]
dist=root/"frontend/build/dist"
out=Path(os.environ.get("COLLAB_UI_OUT",root/"ai/co2d"))
out.mkdir(exist_ok=True,parents=True)
origin=sys.argv[1]
assert re.fullmatch(r"http://127\.0\.0\.1:\d+",origin)
with sync_playwright() as pw:
    browser=pw.chromium.launch(headless=True)
    page=browser.new_page(viewport={"width":1440,"height":900},service_workers="block")
    page.set_default_timeout(8500)
    errors=[]
    page.on("response",lambda r:print("HTTP",r.status,r.url[:160],flush=True) if r.status>=400 else None)
    page.on("pageerror",lambda e: errors.append(str(e)[:300]))
    page.on("console",lambda m:print(m.type,m.text[:240],flush=True) if m.type=="error" else None)
    def serve(route):
        url=urlsplit(route.request.url)
        if url.hostname!="127.0.0.1" or not route.request.url.startswith(origin+"/"):
            return route.abort()
        if url.path.startswith("/api/"):
            return route.continue_()
        file=(dist/unquote(url.path.lstrip("/"))).resolve()
        if not file.is_relative_to(dist) or not file.is_file():
            return route.fulfill(status=404,body="")
        return route.fulfill(path=file)
    page.route("**/*",serve)
    def shot(name):
        page.wait_for_timeout(360)
        page.screenshot(path=out/(name+".png"))
        print(name,page.locator("body").inner_text()[:220],errors[:3],flush=True)
    def button(label):
        return page.get_by_role("button",name=label,exact=True).first
    def masks(count):
        overlays=page.locator(".n-modal-mask:visible")
        expect(overlays).to_have_count(count)
        assert overlays.evaluate_all("""rows=>rows.every(el=>{
            const box=el.getBoundingClientRect(),css=getComputedStyle(el);
            return box.width===innerWidth && box.height===innerHeight &&
                css.backgroundColor!=="rgba(0, 0, 0, 0)" && css.pointerEvents!=="none";
        })""")
    def click(label):
        if label in ["协作偏好","上下文与交接","团队模板","角色库","接入与账号","执行权限","消息展示","外观与动效"]:
            if page.locator(".co2-narrow").first.is_visible():
                page.locator(".co2-narrow").first.click()
                page.get_by_role("option",name=label,exact=True).click()
            else:
                page.locator(".co-pref-nav").get_by_role("tab",name=label,exact=True).click()
        else: button(label).click()
    try:
        page.goto(origin+"/index.html",timeout=30000)
        page.locator(".wb-mode-switch").first.click()
        page.locator(".mode-switch-option").last.click()
        page.locator(".co2-setup").wait_for()
        # plan-co25-1 新建协作使用常规首页组件，只有编辑和确认操作需要蒙层。
        start=page.locator(".co2-launch")
        masks(0)
        assert not start.evaluate("el=>!!el.closest('[role=dialog]')")
        texture=page.locator('.co2-setup [data-plugin="home-texture"]')
        expect(texture).to_be_visible()
        assert texture.evaluate("el=>getComputedStyle(el).pointerEvents==='none'")
        badge=start.locator(".es-badge")
        assert start.locator(".es-dot").count()==8
        badge.hover()
        expect(page.locator('.es-note[data-open=true]')).to_be_visible()
        page.keyboard.press("Escape")
        expect(page.locator(".es-note")).to_have_attribute("data-open","false")
        expect(start).to_be_visible()
        page.mouse.move(450,110)
        page.set_viewport_size({"width":1280,"height":720})
        expect(start.get_by_role("button",name="开始协作")).to_be_in_viewport(ratio=1)
        start.locator(".co2-choices button").first.click()
        start.get_by_role("button",name="从头组建").click()
        page.locator(".co2-modal input[aria-label=成员名称]").wait_for()
        masks(1)
        page.keyboard.press("Escape")
        masks(0)
        expect(start.locator(".co2-choices button").first).to_have_attribute("aria-pressed","true")
        page.set_viewport_size({"width":1440,"height":900})
        shot("setup")
        # plan-co25-1 新建页齿轮会卸载协作宿主，直接返回才恢复表单，明确从模板启动应得到新表单。
        title=start.get_by_label("协作名称",exact=True)
        # plan-co25-1 协作输入卡与常规模式保持一致，聚焦不改变外边框也不出现内框线。
        start_box=start.locator(".co2-start-form")
        before_start=start_box.evaluate("el=>{const s=getComputedStyle(el);return [s.borderTopColor,s.boxShadow];}")
        title.focus()
        after_start=start_box.evaluate("el=>{const s=getComputedStyle(el),i=el.querySelector('.n-input'),t=el.querySelector('input');return [s.borderTopColor,s.boxShadow,getComputedStyle(i).boxShadow,getComputedStyle(t).outlineStyle];}")
        assert after_start[:2]==before_start and after_start[2]=="none" and after_start[3]=="none", (before_start,after_start)
        title.fill("新建草稿")
        start.locator(".co2-adjust button").click()
        start.get_by_role("button",name="编辑 甲",exact=True).click()
        page.locator(".co2-modal input[aria-label=成员名称]").fill("新成员")
        page.locator(".co2-modal").get_by_role("button",name="保存",exact=True).click()
        start.get_by_role("switch",name="同时保存为团队模板").click()
        start.get_by_label("团队名称",exact=True).fill("临时评审")
        start.get_by_role("button",name="协作设置",exact=True).click()
        page.locator(".co2-settings-grid").wait_for()
        page.get_by_text("返回工作区",exact=True).first.click()
        expect(title).to_have_value("新建草稿")
        expect(start.get_by_label("团队名称",exact=True)).to_have_value("临时评审")
        expect(start.get_by_role("button",name="编辑 新成员",exact=True)).to_be_visible()
        start.get_by_role("button",name="协作设置",exact=True).click()
        click("团队模板")
        page.locator(".co2-template").first.get_by_role("button",name="开始协作").click()
        expect(title).to_have_value("")
        expect(start.get_by_role("switch",name="同时保存为团队模板")).to_have_attribute("aria-checked","false")
        start.locator(".co2-adjust button").click()
        expect(start.get_by_role("button",name="编辑 甲",exact=True)).to_be_visible()
        # plan-co25-1 已有会话的展开必须在本地完成，保留同一行以免重建菜单和提示。
        side=page.locator(".co-sidebar")
        room=side.locator(".sb-session").filter(has_text="起始任务").first
        room.wait_for()
        assert page.locator(".co2-choices button").count()>=1
        item=side.locator(".sb-project-name").first
        calls=[]
        page.on("request",lambda req:calls.append(req.url) if req.url.endswith("/api/collaboration/rooms") else None)
        handle=room.element_handle()
        item.click()
        assert item.get_attribute('aria-expanded')=='false'
        assert room.evaluate("e=>!!e.closest('[inert]')")
        item.press("Enter")
        assert item.get_attribute('aria-expanded')=='true'
        assert handle.evaluate("e=>e.isConnected&&!e.closest('[inert]')")
        assert not calls,calls
        room.locator(".sb-session-more").click()
        page.get_by_role("menuitem",name="重命名").click()
        masks(1)
        name=page.get_by_label("会话名称",exact=True).first
        name.fill("回归任务")
        name.press("Enter")
        masks(0)
        expect(side.locator(".sb-session").filter(has_text="回归任务")).to_have_count(1)
        # 还原隔离夹具名称以继续验证原会话的历史与交流。
        side.locator(".sb-session").filter(has_text="回归任务").locator(".sb-session-more").click()
        page.get_by_role("menuitem",name="重命名").click()
        name.fill("起始任务")
        click("保存")
        masks(0)
        side.get_by_role("tab",name="分组").click()
        room.wait_for()
        side.get_by_role("tab",name="项目").click()
        # plan-co25-1 搜索弹窗统一弹窗样式并展示 V2 团队头像。
        side.locator('[data-room-action="search"]').click()
        page.locator(".co-room-search .co-match-item").first.wait_for()
        masks(1)
        assert page.locator(".co-room-search .co-match-item .co2-stack .co2-avatar").count()>=1
        page.keyboard.press("Escape")
        masks(0)
        page.locator(".co-sidebar").get_by_text("起始任务",exact=True).first.click()
        page.locator(".co2-compose").wait_for()
        # plan-co25-1 消息输入框聚焦保持与常规模式一致：无外框加深、无内层焦点描边。
        compose_box=page.locator(".co2-compose")
        compose_input=compose_box.locator("textarea").first
        compose_input.blur()
        before_compose=compose_box.evaluate("el=>{const s=getComputedStyle(el);return [s.borderTopColor,s.boxShadow];}")
        compose_input.focus()
        after_compose=compose_box.evaluate("el=>{const s=getComputedStyle(el),i=el.querySelector('.n-input'),t=el.querySelector('textarea');return [s.borderTopColor,s.boxShadow,getComputedStyle(i).boxShadow,getComputedStyle(t).outlineStyle];}")
        assert after_compose[:2]==before_compose and after_compose[2]=="none" and after_compose[3]=="none", (before_compose,after_compose)
        assert not texture.count() and not page.locator(".es-note").count()
        page.locator(".co2-answer").first.wait_for()
        shot("room")
        page.locator(".co2-nav button").last.click()
        page.locator(".co2-rail .co2-note").first.wait_for()
        expect(page.get_by_role("combobox",name="按成员筛选交流")).to_be_visible()
        assert not re.search(r"[⌄⌃‹›＋]|•••",page.locator(".co2-head").inner_text()+page.locator(".co2-body").inner_text())
        shot("events")
        click("团队")
        click("编辑团队")
        page.locator(".co2-modal").first.wait_for()
        page.locator(".co2-person").first.locator("button").first.click()
        page.locator(".co2-avatars").wait_for()
        masks(2)
        shot("member")
        page.keyboard.press("Escape")
        masks(1)
        page.keyboard.press("Escape")
        masks(0)
        page.locator(".co2-compose textarea").first.fill("@甲 请单独复核")
        page.locator(".co2-compose textarea").first.press("Enter")
        page.get_by_text("请单独复核",exact=True).first.wait_for()
        page.locator(".co2-round").last.get_by_text("答复-甲-model-a",exact=True).first.wait_for()
        assert page.locator(".co2-round").last.locator(".co2-answer").count()==1
        shot("reply")
        page.set_viewport_size({"width":740,"height":710})
        shot("narrow")
        page.set_viewport_size({"width":1440,"height":900})
        page.wait_for_timeout(380)
        click("协作设置")
        page.locator(".co2-settings-grid").wait_for()
        shot("settings")
        tabs=page.locator(".co-pref-nav [role=tab]")
        assert tabs.count()==8
        tabs.first.press("ArrowRight")
        assert tabs.nth(1).get_attribute('aria-selected')=='true'
        tabs.nth(1).press("Home")
        page.get_by_role("combobox",name="默认协作方式").click()
        assert page.get_by_role("option").count()==5
        page.keyboard.press("Escape")
        page.get_by_role("listbox").first.wait_for(state="hidden")
        click("执行权限")
        before=page.request.get(origin+"/api/settings/global").json()["collab_codex_sandbox"]
        page.get_by_role("combobox",name="Codex 沙盒范围").click()
        page.get_by_role("option",name="只读" if before!="read-only" else "工作区可写").click()
        masks(1)
        page.get_by_role("button",name="取消",exact=True).last.click()
        masks(0)
        assert page.request.get(origin+"/api/settings/global").json()["collab_codex_sandbox"]==before
        click("消息展示")
        expect(page.locator(".co2-preview").get_by_text("即时生效",exact=True)).to_be_visible()
        page.get_by_role("button",name=re.compile("全部交流")).first.click()
        assert page.locator(".co2-preview .co2-exchange").first.is_visible()
        page.get_by_role("button",name=re.compile("关键消息")).first.click()
        click("外观与动效")
        motion=page.get_by_role("switch",name="减少动态效果")
        if motion.is_enabled():
            motion.click()
            assert page.locator("html").get_attribute("data-motion")=="reduced"
            motion.click()
            assert page.locator("html").get_attribute("data-motion")=="full"
        click("协作偏好")
        limit=page.get_by_label("自主交流上限",exact=True).first
        limit.fill("１１３")
        limit.press("Enter")
        page.wait_for_timeout(440)
        assert page.request.get(origin+"/api/settings/global").json()["collab_exchange_limit"]==113
        click("上下文与交接")
        shot("handoff")
        assert page.get_by_label("保留近期任务",exact=True).first.input_value()=="180"
        prompt_box=page.get_by_label("协作附加提示词",exact=True).first
        prompt_box.fill("先核对回归清单")
        expect(page.locator(".co2-preview").get_by_text("附加要求：先核对回归清单",exact=True)).to_be_visible()
        prompt_box.fill("")
        page.wait_for_timeout(380)
        click("团队模板")
        shot("templates")
        click("角色库")
        shot("roles")
        click("接入与账号")
        shot("sources")
        click("团队模板")
        page.locator(".co2-template").first.get_by_role("button",name="开始协作").click()
        page.locator(".co2-setup").wait_for()
        assert page.locator(".co2-choices button[aria-pressed=true]").count()==1
        page.locator(".co2-adjust button").click()
        page.locator(".co2-person").first.wait_for()
        assert page.locator(".co2-person").count()==3
        page.get_by_label("协作名称",exact=True).first.fill("离线阅读设计评审")
        click("开始协作")
        page.locator(".co2-empty").wait_for()
        click("独立分析")
        expect(page.get_by_role("button",name="独立分析",exact=True)).to_have_attribute("aria-pressed","true")
        composer=page.locator(".co2-compose textarea").first
        composer.fill("离线阅读功能怎么做？请从各自的角度给出建议。")
        composer.press("Enter")
        click("并排对比")
        assert page.locator(".co2-replies.is-compare article").count()==3
        shot("compare")
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        click("综合观点")
        text=composer.input_value()
        assert "按文章缓存" in text and "先明确离线边界" in text and "验证三个场景" in text
        assert page.locator(".co2-round").count()==1
        composer.fill("一份草稿")
        click("协作设置")
        page.locator(".co2-settings-grid").wait_for()
        page.set_viewport_size({"width":760,"height":720})
        page.emulate_media(color_scheme="dark",reduced_motion="reduce")
        shot("settings-narrow")
        assert page.locator(".co2-settings-grid .ui-card-row").first.bounding_box()["height"]<150
        click("查看预览")
        page.locator(".co2-preview").wait_for()
        click("收起预览")
        page.locator(".co2-preview").wait_for(state="hidden")
        click("上下文与交接")
        assert page.get_by_label("保留近期任务",exact=True).first.input_value()=="180"
        shot("handoff-narrow")
        assert page.locator(".co2-settings-grid .ui-card-row").first.bounding_box()["height"]<150
        assert page.locator(".wb-collaboration").evaluate("e=>e.scrollWidth<=e.clientWidth+1")
        assert page.evaluate("document.documentElement.scrollWidth<=innerWidth")
        assert not errors,errors
    except BaseException:
        shot("failed")
        print(page.locator("body").inner_text()[-1300:],errors,flush=True)
        raise
    finally:browser.close()
