"""Ordinary native room-history smoke source; fake HTTP/WS and no writes."""
from pathlib import Path
import re
import runpy
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Error

tests = Path(__file__).resolve().parent.parent
shared = runpy.run_path(str(tests / "design" / "entry_matrix.py"))
expect = shared["expect"]
rooms = [
    dict(id=61, project=2, title="异项目的协作甲", running=False, waiting=False, archived=False,
         members=[dict(agent="chatcoder", name="ChatCoder", model="sample", effort="normal")], updated=200),
    dict(id=62, project=1, title="协作乙", running=False, waiting=False, archived=False,
         members=[dict(agent="chatcoder", name="ChatCoder", model="sample", effort="normal")], updated=100),
]
stamp = 1791000000000
draft = "只读回看时保留这段未发草稿"


def round_(mid, prompt, **kwargs):
    return dict(dict(id=mid, started=stamp+mid, prompt=prompt, running=False,
                     jobs=[dict(agent="chatcoder", text=f"历史回答 {mid}", state="done", stage="")]), **kwargs)


def page(row, queue=None):
    return dict(rounds=[row], more=False, queue=queue or [])


outline_a = [dict(id=i, prompt=f"甲的旧任务 {i}", started=stamp+i,
                  resources={"ignored": "大纲不展示资源"}) for i in range(101, 153)]
outline_b = [dict(id=201, prompt="乙的独立索引", started=stamp+201)]


def api(_c, method, path, args, _request):
    if method != "GET":
        return None
    if path == "/api/projects":
        project = shared["project"]
        return [project, dict(project, id=2, name="已有授权项目", path="D:/sample/known")]
    if path.endswith("/files/search"):
        return []
    if path == "/api/collaboration/rooms":
        return rooms
    match = re.fullmatch(r"/api/collaboration/rooms/(61|62)(/outline)?", path)
    if not match:
        return None
    rid = int(match[1])
    if match[2]:
        assert not args, args
        return outline_a if rid == 61 else outline_b
    if "after" not in args:
        assert not args, args
        if rid == 62:
            return page(round_(906, "乙的当前对话"))
        current = round_(905, "甲的当前对话", running=True, pending=dict(id="live-p", agent="chatcoder", label="仍在当前对话的确认",
                         detail=dict(kind="question", questions=[dict(question="当前需要确认")])))
        return page(current, [dict(id="expected", prompt="仍在当前对话的队列", targets=["chatcoder"],
                                   mode="relay", created=stamp)])
    assert rid == 61 and args["limit"] == "1", (rid, args)
    mid = int(args["after"])
    assert args == {"after": str(mid), "before": str(mid+1), "limit": "1"}, args
    if mid == 102:
        return page(round_(103, "邻居不应代替目标"))
    if mid == 103:
        return page(round_(mid, f"甲的旧任务 {mid}", room_id=62))
    if mid == 104:
        return page(round_(mid, f"甲的旧任务 {mid}", running=True))
    if mid == 105:
        return page(round_(mid, f"甲的旧任务 {mid}", started=stamp+mid+1))
    return page(round_(mid, f"甲的旧任务 {mid}", pending_list=[dict(id="bad", label="不能显示历史审批")]),
                [dict(id="bad", prompt="不能显示历史队列")])


def scenario(c):
    if c.legacy:
        return
    p = c.page
    root = p.locator('[data-plugin="rooms"]')
    ctl = root.get_by_role("button", name="历史大纲", exact=True)
    history = root.get_by_role("region", name="协作历史大纲")
    editor = root.get_by_role("textbox", name="协作任务", exact=True)
    preview = history.get_by_role("region", name=re.compile(r"^只读历史轮次 #"))
    held, delayed, focus_late = [], [], []

    def defer(route):
        u = urlsplit(route.request.url)
        q = parse_qs(u.query)
        if u.path.endswith("/61") and q.get("after") == ["110"]:
            assert route.request.method == "GET"
            assert q == dict(after=["110"], before=["111"], limit=["1"])
            held.append(route)
        elif u.path.endswith("/61") and q.get("after") == ["111"]:
            assert route.request.method == "GET"
            assert q == dict(after=["111"], before=["112"], limit=["1"])
            focus_late.append(route)
        elif u.path.endswith("/62/outline"):
            assert route.request.method == "GET" and not q
            delayed.append(route)
        else:
            route.fallback()

    p.route(re.compile(r"/api/collaboration/rooms/(?:61\?|62/outline)"), defer)

    def count_outline():
        return sum(path.endswith("/outline") and "/collaboration/rooms/" in path for _, path, _ in c.requests)

    def open_room(title):
        root.locator("article").filter(has_text=title).get_by_role("button", name="打开", exact=True).click()

    def wait_for(requests):
        for _ in range(120):
            if requests:
                return
            p.wait_for_timeout(25)
        assert False, "request did not enter scoped hold lane"

    def release(request, data):
        try:
            request.fulfill(json=data)
        except Error:
            assert request.request.failure is not None

    p.keyboard.press("Control+k")
    field = p.get_by_role("dialog", name="查找任务、操作和文件").get_by_role("combobox")
    expect(field).to_be_focused()
    field.fill("协作")
    p.get_by_role("option", name="协作", exact=True).click()
    open_room("异项目的协作甲")
    expect(root.locator("[data-round='905']")).to_contain_text("甲的当前对话")
    expect(root.get_by_text("仍在当前对话的队列")).to_be_visible()
    expect(root.get_by_text("当前需要确认", exact=True)).to_be_visible()
    assert count_outline() == 0 and not held
    editor.fill(draft)
    ctl.click()
    expect(ctl).to_have_attribute("aria-expanded", "true")
    expect(history.get_by_role("button",name=re.compile(r"^查看轮次 #"))).to_have_count(24)
    assert count_outline() == 1
    search = history.get_by_role("textbox", name="筛选历史大纲")
    search.fill("#145")
    expect(history.get_by_role("button", name="查看轮次 #145", exact=True)).to_be_visible()
    assert count_outline() == 1
    search.fill("")
    anchor = history.get_by_role("button", name="查看轮次 #101", exact=True)
    anchor.press("Enter")
    expect(preview).to_contain_text("历史回答 101")
    expect(preview).to_be_focused()
    expect(root.locator("[data-round='905']")).to_be_visible()
    expect(root).not_to_contain_text("不能显示历史队列")
    expect(root).not_to_contain_text("不能显示历史审批")
    expect(root).not_to_contain_text("大纲不展示资源")
    expect(editor).to_have_value(draft)
    history.get_by_role("button", name="返回大纲", exact=True).click()
    expect(anchor).to_be_focused()
    for rid, error in [(102, "无法核对这一轮历史，未切换到其他轮次。"), (103, "无法核对这一轮历史，未切换到其他轮次。"),
                       (104, "该轮仍在执行，请查看当前对话。"), (105, "无法核对这一轮历史，未切换到其他轮次。")]:
        history.get_by_role("button", name=f"查看轮次 #{rid}", exact=True).click()
        expect(history.get_by_text(error,exact=True)).to_be_visible()
        expect(preview).to_have_count(0)

    history.get_by_role("button", name="查看轮次 #111", exact=True).click()
    wait_for(focus_late)
    editor.focus()
    release(focus_late[0], page(round_(111, "甲的旧任务 111")))
    expect(preview).to_contain_text("历史回答 111")
    expect(editor).to_be_focused()
    expect(editor).to_have_value(draft)
    history.get_by_role("button", name="返回大纲", exact=True).click()
    history.get_by_role("button", name="查看轮次 #110", exact=True).click()
    wait_for(held)
    root.get_by_role("button", name="全部协作", exact=True).click()
    open_room("协作乙")
    expect(root.locator("[data-round='906']")).to_contain_text("乙的当前对话")
    expect(history).to_have_count(0)
    ctl.click()
    wait_for(delayed)
    root.get_by_role("button", name="全部协作", exact=True).click()
    open_room("异项目的协作甲")
    expect(editor).to_have_value(draft)
    expect(history).to_have_count(0)
    ctl.click()
    expect(anchor).to_be_visible()
    release(held[0], page(round_(110, "甲的旧任务 110", jobs=[dict(agent="chatcoder", text="迟到定位不得出现")])))
    release(delayed[0], outline_b)
    p.wait_for_timeout(250)
    expect(preview).to_have_count(0)
    expect(history.get_by_text("乙的独立索引", exact=True)).to_have_count(0)
    expect(history.get_by_text("迟到定位不得出现", exact=True)).to_have_count(0)
    expect(editor).to_have_value(draft)
    assert count_outline() == 2 and len(held) == len(delayed) == len(focus_late) == 1
    history.get_by_role("button", name="关闭历史", exact=True).click()
    expect(ctl).to_be_focused()
    assert all(method == "GET" for method, _, _ in c.requests)


if __name__ == "__main__":
    shared["run"]({"room-outline": (scenario, api)})
