"""V56 ordinary native entry: synthetic chooser and drop ownership, no real requests or writes."""
from argparse import ArgumentParser
from pathlib import Path
import re
import runpy
from urllib.parse import unquote, urlsplit

from playwright.sync_api import expect, sync_playwright

base = runpy.run_path(str(Path(__file__).with_name("sessions.browser.py")))
projects = [
    dict(id=1, name="合成工作区甲", path="D:/synthetic/a", archived=False, pinned=False),
    dict(id=2, name="合成工作区乙", path="D:/synthetic/b", archived=False, pinned=False),
]


def run(browser, dist, mode):
    isolated = mode != "legacy"
    selected_projects = [] if mode == "no-project" else projects
    uploads, blocked, errors = [], [], []
    page = browser.new_page(viewport={"width": 1360, "height": 840}, service_workers="block")
    page.set_default_timeout(6500)
    page.add_init_script(
        "localStorage.setItem('chatcoder.native.project','1');"
        "localStorage.setItem('chatcoder.ui-prefs',JSON.stringify({language:'zh'}));"
    )
    if isolated:
        page.add_init_script(
            "window.chatcoderAPI={getBackendPort:async()=>19991,getNativeCapabilities:async()=>"
            "({isolated:true,protocols:['openai'],git:false,checkModels:false,textUploads:true})};"
        )
    else:
        page.add_init_script("""(() => {
          const real = window.fetch.bind(window);
          window.__fixtureDrop = {started:0,aborted:0,signal:false};
          window.fetch = (url, init) => {
            const file = init?.body instanceof FormData && init.body.get("file");
            if (new URL(String(url),location.href).pathname !== "/api/upload" || file?.name !== "slow-drop.txt")
              return real(url,init);
            window.__fixtureDrop.started++;
            window.__fixtureDrop.signal = init?.signal instanceof AbortSignal;
            return new Promise((resolve,reject) => {
              const abort=()=>{window.__fixtureDrop.aborted++;reject(new DOMException("Fixture abort","AbortError"));};
              if(init?.signal?.aborted) abort();
              else init?.signal?.addEventListener("abort",abort,{once:true});
            });
          };
        })();""")

    def route(route):
        req = route.request
        url = urlsplit(req.url)
        if url.netloc != "127.0.0.1:19991":
            blocked.append((req.method, url.path))
            return route.abort()
        if req.method == "POST" and url.path == "/api/upload" and not isolated:
            raw = req.post_data_buffer or b""
            uploads.append(raw)
            assert b"valid-owner.txt" in raw and b"old-alpha.txt" not in raw and b"old-beta.txt" not in raw
            return route.fulfill(json=dict(
                file_id="sample-file",filename="valid-owner.txt",path="sample-file/valid-owner.txt",
                url="/api/uploads/sample-file/valid-owner.txt",size=8,mime_type="text/plain",type="text",
            ))
        if req.method != "GET":
            blocked.append((req.method, url.path))
            return route.abort()
        if url.path == "/api/projects":
            return route.fulfill(json=selected_projects)
        if url.path.startswith("/api/"):
            return route.fulfill(json=base["fixture"](url.path))
        resource = (dist / unquote(url.path.lstrip("/"))).resolve()
        if resource.is_relative_to(dist) and resource.is_file():
            return route.fulfill(path=resource)
        return route.abort()

    page.route(re.compile(r"^https?://"), route)
    page.route_web_socket(re.compile(r"^wss?://"), lambda _ws: None)
    page.on("pageerror", lambda exc: errors.append(str(exc)[:160]))

    try:
        page.goto("http://127.0.0.1:19991/index.html", timeout=90000)
        home = page.locator(".wb-shell[data-route='home'] .wb-home")
        box = home.get_by_role("textbox",name="输入消息",exact=True)
        attach = home.get_by_role("button",name="添加附件",exact=True)
        workspace = home.locator(".desk-project-picker")
        inputs = home.locator(".native-composer input[type=file]")
        chips = home.locator(".native-files")

        def pick():
            with page.expect_file_chooser() as pending:
                attach.click()
            result = pending.value
            assert result.is_multiple()
            assert result.element.get_attribute("accept") == (".txt,.md,.markdown,.csv,.tsv" if isolated else None)
            return result

        def switch(name):
            workspace.click()
            page.get_by_role("option",name=re.compile(name)).click()
            expect(workspace).to_contain_text(name)

        def late(node, name):
            # Deliver a change to the old actual chooser node, even if detach makes
            # the browser normally suppress its native completion.
            node.evaluate("""(input,name)=>{
              const data=new DataTransfer();
              data.items.add(new File(["LATEREAD"],name,{type:"text/plain"}));
              input.files=data.files;
              input.dispatchEvent(new Event("change",{bubbles:true}));
            }""", name)

        def blink():
            home.evaluate("""el=>{
              const center=el.closest(".app-center");
              if(!center||center.inert) throw Error("fixture requires the visible composer center");
              center.inert=true;
              center.inert=false;
            }""")

        def drop(name):
            home.locator(".native-composer").evaluate("""(surface,name)=>{
              const data=new DataTransfer();
              data.items.add(new File(["READONLY"],name,{type:"text/plain"}));
              surface.dispatchEvent(new DragEvent("drop",{bubbles:true,cancelable:true,dataTransfer:data}));
            }""", name)

        if mode == "no-project":
            expect(workspace).to_have_text("添加项目")
            pick().set_files(dict(name="no-project.txt",buffer=b"PASSFILE",mimeType="text/plain"))
            expect(chips).to_contain_text("no-project.txt")
            assert not uploads and not blocked and not errors
            return

        expect(workspace).to_contain_text("合成工作区甲")
        box.fill("甲原有草稿")
        original = box.element_handle()
        a = pick()
        switch("合成工作区乙")
        expect(inputs).to_have_count(0)
        assert not a.element.evaluate("el=>el.isConnected")
        box.fill("乙原有草稿")
        b = pick()
        late(a.element, "old-alpha.txt")
        expect(chips).to_have_count(0)
        expect(box).to_have_value("乙原有草稿")
        switch("合成工作区甲")
        assert not b.element.evaluate("el=>el.isConnected")
        assert box.evaluate("(el,original)=>el===original", original)
        expect(box).to_have_value("甲原有草稿")
        c = pick()
        late(b.element, "old-beta.txt")
        late(a.element, "old-alpha.txt")
        expect(chips).to_have_count(0)
        assert not uploads
        c.set_files(dict(name="valid-owner.txt",buffer=b"PASSFILE",mimeType="text/plain"))
        expect(chips).to_contain_text("valid-owner.txt")
        expect(inputs).to_have_count(0)
        expect(box).to_have_value("甲原有草稿")
        assert len(uploads) == (0 if isolated else 1)

        concealed = pick()
        # Deliver a file on the old node in the same JS stack as inert→visible:
        # takeRecords() must work before the async visibility callback.
        concealed.element.evaluate("""input=>{
          const center=input.closest(".app-center");
          if(!center||center.inert) throw Error("fixture requires the visible composer center");
          center.inert=true;
          center.inert=false;
          const data=new DataTransfer();
          data.items.add(new File(["STALE"],"hidden-old.txt",{type:"text/plain"}));
          input.files=data.files;
          input.dispatchEvent(new Event("change",{bubbles:true}));
        }""")
        expect(inputs).to_have_count(0)
        expect(chips).not_to_contain_text("hidden-old.txt")
        assert len(uploads) == (0 if isolated else 1)

        cancelled = pick()
        cancelled.element.evaluate("el=>el.dispatchEvent(new Event('cancel'))")
        expect(inputs).to_have_count(0)
        late(cancelled.element, "cancelled.txt")
        expect(chips).not_to_contain_text("cancelled.txt")

        if isolated:
            drop("same-drop.md")
            expect(chips).to_contain_text("same-drop.md")
            assert not uploads
        else:
            drop("slow-drop.txt")
            page.wait_for_function("window.__fixtureDrop.started===1")
            assert page.evaluate("window.__fixtureDrop.signal") is True
            blink()
            page.wait_for_function("window.__fixtureDrop.aborted===1")
            # A request already displayed to the fake fetch is still a dispatched request.
            assert page.evaluate("window.__fixtureDrop.started") == 1
            drop("slow-drop.txt")
            page.wait_for_function("window.__fixtureDrop.started===2")
            switch("合成工作区乙")
            page.wait_for_function("window.__fixtureDrop.aborted===2")
            expect(chips).to_have_count(0)
            switch("合成工作区甲")
            expect(chips).to_contain_text("valid-owner.txt")
            expect(chips).not_to_contain_text("slow-drop.txt")
            assert len(uploads) == 1
        expect(box).to_have_value("甲原有草稿")
        route_owner = pick()
        page.locator(".desk-task .desk-open").filter(has_text="工作记录 30").first.click()
        expect(page.locator(".wb-shell[data-route='chat'] .native-composer")).to_be_visible()
        assert not route_owner.element.evaluate("el=>el.isConnected")
        late(route_owner.element, "old-home.txt")
        expect(page.locator(".native-composer .native-files")).to_have_count(0)
        page.keyboard.press("Control+n")
        expect(box).to_have_value("甲原有草稿")
        expect(chips).not_to_contain_text("old-home.txt")
        assert len(uploads) == (0 if isolated else 1)
        assert not blocked and not errors, (blocked, errors)
    finally:
        page.close()


if __name__ == "__main__":
    cli = ArgumentParser()
    cli.add_argument("dist", type=Path)
    dist = cli.parse_args().dist.resolve(strict=True)
    assert (dist/"index.html").is_file() and not (dist/"performance.html").exists()
    with sync_playwright() as pw:
        browser = pw.chromium.launch(headless=True)
        for mode in ("isolated", "legacy", "no-project"):
            run(browser, dist, mode)
        browser.close()
