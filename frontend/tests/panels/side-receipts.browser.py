"""侧聊引用、同帧操作与回执。HTTP/WS 都在内存，不接触真实会话。"""
import json
import re
import sys
from playwright.sync_api import expect
from panel_fixture import base, button, open_panel


def repeat(item):
    expect(item).to_be_enabled()
    item.evaluate("el=>{el.click();el.click();el.click()}")


def run(before, legacy, ordinary):
    def child(i, parent=30):
        return dict(base["sessions"][0], id=i, side_parent_id=parent, side_kind="side", title=f"演示侧聊 {i}")

    data = [child(101), child(102)]
    posts, deletes = [], []
    mismatch = False
    accepted = False

    def api(method, path, query, req):
        if path == "/api/sessions/30/side-sessions":
            if method == "GET":
                return data
            if method == "POST":
                i = len(posts) + 103
                posts.append(i)
                if mismatch:
                    return child(i, 29)
                data.append(child(i))
                return data[-1]
        if method == "DELETE" and path.startswith("/api/sessions/"):
            assert query.get("permanent") == "true"
            sid = int(path.split("/")[-1])
            deletes.append(sid)
            if accepted:
                data[:] = [c for c in data if c["id"] != sid]
            return dict(ok=accepted)
        matched = re.fullmatch(r"/api/turns/sessions/(1\d\d)(/messages(?:/page)?)?", path)
        if matched:
            sid = int(matched[1])
            turns, messages = base["history"](sid)
            messages[1]["content"]["text"] = f"演示回复 {sid}"
            if matched[2] == "/messages/page":
                return dict(items=messages[:2], context=[], has_before=False, has_after=False,
                            before_id=messages[0]["id"], after_id=messages[1]["id"], revision=1, boundary_turn_ids=[])
            return messages[:2] if matched[2] else turns[:1]
        if re.fullmatch(r"/api/sessions/1\d\d", path):
            return child(int(path.split("/")[-1]))
        if re.fullmatch(r"/api/turns/sessions/1\d\d/.*", path):
            return base["fixture"](re.sub(r"/sessions/1\d\d/", "/sessions/1/", path))
        return None

    with open_panel("side", api, legacy=legacy, ordinary=ordinary) as ctx:
        page = ctx.page
        chat = ctx.panel.locator(".sd-panel")
        tabs = chat.get_by_role("tab")
        expect(tabs).to_have_count(2)
        body = chat.locator(".sd-body")
        expect(body).to_contain_text("演示回复 102")
        draft = chat.get_by_label("侧边消息", exact=True)
        if not legacy:
            draft.fill("仅在侧边 102 保留")
        tabs.first.click()
        expect(body).to_contain_text("演示回复 101")
        if not legacy:
            expect(draft).to_have_value("")
        quote = button(chat, "引用主对话上下文")
        quote.click()
        picker = chat.locator(".sd-picker")
        expect(picker.locator(".sd-pick")).to_have_count(50 if legacy else 20)
        button(picker, "全选").click()
        expect(picker.locator(".sd-picker-count")).to_have_text("已选 50 轮")
        button(picker, "取消全选").click()
        picker.locator(".sd-pick").first.click()
        if not legacy:
            picker.locator(".n-pagination-item").filter(has_text=re.compile("^3$")).click()
            expect(picker.locator(".sd-pick")).to_have_count(10)
            picker.locator(".sd-pick").last.click()
            expect(picker.locator(".sd-picker-count")).to_have_text("已选 2 轮")
        button(picker, "引用到提问").click()
        expect(chat.locator(".sd-context")).to_contain_text("已引用主对话 " + ("1" if legacy else "2") + " 轮")
        tabs.last.click()
        expect(body).to_contain_text("演示回复 102")
        expect(chat.locator(".sd-context")).to_have_count(0)
        if not legacy:
            expect(draft).to_have_value("仅在侧边 102 保留")
        tabs.first.click()
        expect(body).to_contain_text("演示回复 101")
        expect(chat.locator(".sd-context")).to_have_count(1)
        create = button(chat, "新建侧边会话")
        repeat(create)
        page.wait_for_timeout(360)
        after_create = tabs.count()
        button(chat, "删除侧边会话").click()
        confirm = page.locator(".ui-dialog-footer .btn-danger" if legacy else ".n-dialog .n-button--error-type")
        expect(confirm).to_have_text("删除")
        repeat(confirm)
        confirm.wait_for(state="detached")
        page.wait_for_timeout(200)
        after_denied = tabs.count()
        report = {"legacy": legacy, "ordinary": ordinary, "afterCreate": after_create,
                  "afterDenied": after_denied, "posts": len(posts), "deletes": len(deletes)}
        print(report, flush=True)
        if not before:
            assert after_denied == after_create == 3 and posts == [103] and deletes == [103]
            chat.get_by_role("alert").wait_for()
            expect(create).to_be_disabled()
            expect(button(chat, "删除侧边会话")).to_be_disabled()
            button(chat, "重新读取列表").click()
            expect(body).to_contain_text("演示回复 103")
            assert posts == [103] and deletes == [103]
            accepted = True
            button(chat, "删除侧边会话").click()
            repeat(confirm)
            expect(tabs).to_have_count(2)
            expect(body).to_contain_text("演示回复 102")
            mismatch = True
            repeat(create)
            chat.get_by_role("alert").wait_for()
            assert tabs.count() == 2 and posts == [103, 104] and deletes == [103, 103]
            assert not any("/104" in path for _, path, _ in ctx.requests)
            report.update(validDelete=True, mismatchIgnored=True)
        (ctx.out / "side-receipts.json").write_text(json.dumps(report, indent=2), encoding="utf8")


if __name__ == "__main__":
    flags = {v for v in sys.argv[1:] if v in ("--legacy", "--before", "--ordinary")}
    sys.argv[:] = [v for v in sys.argv if v not in flags]
    run("--before" in flags, "--legacy" in flags, "--ordinary" in flags)
