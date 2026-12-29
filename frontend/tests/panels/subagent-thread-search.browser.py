"""V50 ordinary Vue workbench fixture: offline, synthetic thread search and stale receipts."""
import re
from urllib.parse import parse_qs, urlsplit

from playwright.sync_api import Error, expect

from panel_fixture import base, open_panel

stamp = base["stamp"]
agents = [
    dict(agent_id=91, name="线程甲", status="done", message_count=170, files_count=0, token_usage=0,
         turn_id=None, task_id=None, created_at=stamp, updated_at=stamp),
    dict(agent_id=92, name="线程乙", status="done", message_count=1, files_count=0, token_usage=0,
         turn_id=None, task_id=None, created_at=stamp, updated_at=stamp),
]
owner = []
seen = []


def row(sid, thread, mid, text):
    return dict(id=mid, session_id=sid, thread_id=thread, sender_id=thread, turn_id=None,
                sender_type="agent", msg_type="text", content={"text": text},
                token_usage=0, created_at=stamp)


def page(items, before=False, after=False, context=None):
    return dict(items=items, context=context or [], revision=1, boundary_turn_ids=[],
                has_before=before, has_after=after,
                before_id=items[0]["id"] if items else None, after_id=items[-1]["id"] if items else None)


def hits(mid, more=False):
    return dict(items=[dict(id=mid, turn_id=None, snippet="合成")], has_more=more,
                before_id=mid if more else None)


def api(method, path, args, _req):
    m = re.fullmatch(r"/api/turns/sessions/(\d+)/(subagents|messages/(?:search|page))", path)
    if not m:
        return None
    sid, endpoint = int(m[1]), m[2]
    assert method == "GET"
    if endpoint == "subagents":
        if not owner:
            owner.append(sid)
        return agents
    thread = args.get("thread_id")
    if endpoint == "messages/search":
        assert owner == [sid] and thread == "91", (endpoint, sid, args)
        term = args["q"]
        seen.append(("search", sid, thread, term, args.get("before_id")))
        if term == "历史命中":
            if "before_id" in args:
                assert args["before_id"] == "91130"
                return hits(91070)
            return hits(91130, more=True)
        if term == "游标不一致":
            assert "before_id" not in args
            return dict(hits(91900, more=True), before_id=91901)
        if term == "下页无效":
            if "before_id" in args:
                assert args["before_id"] == "91900"
                return dict(hits(91180, more=True), before_id=91181)
            return hits(91900, more=True)
        if term == "已删目标":
            return hits(91135)
        if term == "异线程响应":
            return hits(91145)
        if term == "缺作用域响应":
            return hits(91155)
        if term == "等待旧定位":
            return hits(91180)
        raise AssertionError((endpoint, args))
    if thread is None:
        assert not any(k in args for k in ("around_id", "after_id") if args.get(k, "").startswith("91")), args
        return None  # normal unmodified parent transcript
    assert owner == [sid] and thread in ("91", "92"), (endpoint, sid, args)
    assert args["limit"] == "80", args
    if thread == "92":
        assert not set(args) & {"around_id", "before_id", "after_id"}, args
        return page([row(sid, 92, 92900, "线程乙现有尾部")])
    if args.get("around_id") == "91130" or args.get("after_id") == "91070":
        seen.append(("hit-or-later", sid, thread, args.get("around_id"), args.get("after_id")))
        return page([row(sid, 91, 91130, "历史命中 原始正文"), row(sid, 91, 91160, "同线程邻居")],
                    before=True, after=True, context=[row(sid, 91, 91135, "已在旁路 context")])
    if args.get("before_id") == "91130" or args.get("around_id") == "91070":
        seen.append(("earlier", sid, thread, args.get("before_id"), args.get("around_id")))
        return page([row(sid, 91, 91070, "历史命中 更早正文")], after=True)
    if args.get("around_id") == "91135":
        return page([row(sid, 91, 91160, "不能用邻居代替目标")],
                    context=[row(sid, 91, 91135, "不能把 context 当锚")])
    if args.get("around_id") == "91145":
        return page([row(sid, 91, 91145, "混合响应的目标"),
                     row(sid, 92, 91146, "不能渲染另一线程"),
                     row(sid + 1, 91, 91147, "不能渲染另一会话")])
    if args.get("around_id") == "91155":
        missing = row(sid, 91, 91155, "缺 thread_id 的旧格式")
        missing.pop("thread_id")
        return page([missing])
    assert not set(args) & {"around_id", "before_id", "after_id"}, args
    return page([row(sid, 91, 91900, "线程甲现有尾部")], before=True)


with open_panel("subagent", api, ordinary=True) as env:
    detail = env.panel.locator(".ni-agent-detail")
    search = detail.get_by_role("search", name="搜索会话")
    field = search.get_by_role("textbox", name="搜索会话")
    flow = detail.get_by_role("region", name="对话记录")
    timeline = detail.get_by_role("group", name="线程历史")
    held = {"search": [], "page": []}

    def defer(route):
        url = urlsplit(route.request.url)
        query = parse_qs(url.query)
        sid = int(url.path.split("/")[4])
        if query.get("q") == ["等待旧搜索"]:
            assert owner == [sid] and query.get("thread_id") == ["91"]
            held["search"].append(route)
        elif query.get("around_id") == ["91180"]:
            assert owner == [sid] and query.get("thread_id") == ["91"]
            held["page"].append(route)
        else:
            route.fallback()

    env.page.route(re.compile(r"/api/turns/sessions/\d+/messages/(?:search|page)\?"), defer)

    def choose(name):
        env.panel.locator(".ni-agent-open").filter(has_text=name).click()

    def text(value):
        if not search.is_visible():
            detail.get_by_role("button", name="查找线程消息", exact=True).click()
        field.fill(value)

    def bounce():
        detail.get_by_role("button", name="返回列表", exact=True).click()
        choose("线程乙")
        expect(flow).to_contain_text("线程乙现有尾部")
        detail.get_by_role("button", name="返回列表", exact=True).click()
        choose("线程甲")
        expect(flow).to_contain_text("线程甲现有尾部")

    def stale_release(kind, response):
        with_route = held[kind][0]
        try:
            with_route.fulfill(json=response)
        except Error:
            # Browser API may actively invalidate an already aborted intercepted request.
            assert with_route.request.failure is not None

    def wait_held(kind):
        for _ in range(100):
            if held[kind]:
                return
            env.page.wait_for_timeout(30)
        assert False, f"scoped {kind} route did not start"

    choose("线程甲")
    expect(flow).to_contain_text("线程甲现有尾部")
    flow.press("Control+f")
    expect(search).to_be_visible()
    assert not env.page.locator(".chat-panel .ntr-search-wrap").count()
    text("历史命中")
    expect(flow).to_contain_text("历史命中 原始正文")
    # A hit already shown as context still needs direct items proof.
    text("已删目标")
    expect(search.get_by_text("无法定位此条消息", exact=True)).to_be_visible()
    expect(flow).to_contain_text("历史命中 原始正文")
    text("历史命中")
    search.get_by_role("button", name="更早的结果", exact=True).click()
    expect(flow).to_contain_text("历史命中 更早正文")
    timeline.get_by_role("button", name="后续消息", exact=True).click()
    expect(flow).to_contain_text("历史命中 原始正文")
    timeline.get_by_role("button", name="更早的消息", exact=True).click()
    expect(flow).to_contain_text("历史命中 更早正文")
    timeline.get_by_role("button", name="返回最新", exact=True).click()
    expect(flow).to_contain_text("线程甲现有尾部")
    expect(timeline).to_have_count(0)
    text("游标不一致")
    expect(search.get_by_text("1/1", exact=True)).to_be_visible()
    expect(search.get_by_role("button", name="更早的结果", exact=True)).to_have_count(0)
    text("下页无效")
    search.get_by_role("button", name="更早的结果", exact=True).click()
    expect(search.get_by_role("button", name="更早的结果", exact=True)).to_have_count(0)
    expect(flow).to_contain_text("线程甲现有尾部")
    expect(timeline).to_have_count(0)
    text("长" * 201)
    expect(detail.get_by_text("请将关键词缩短至 200 个字符以内。", exact=True)).to_be_visible()
    expect(search.get_by_role("button", name="重试搜索", exact=True)).to_have_count(0)
    for bad in ("已删目标", "异线程响应", "缺作用域响应"):
        text(bad)
        expect(search.get_by_text("无法定位此条消息", exact=True)).to_be_visible()
        expect(flow).to_contain_text("线程甲现有尾部")
        expect(timeline).to_have_count(0)

    text("等待旧定位")
    wait_held("page")
    bounce()
    stale_release("page", page([row(owner[0], 91, 91180, "迟到定位不能显示")]))
    text("等待旧搜索")
    wait_held("search")
    bounce()
    stale_release("search", hits(91180))
    expect(flow).to_contain_text("线程甲现有尾部")
    expect(flow).not_to_contain_text("迟到定位不能显示")
    expect(timeline).to_have_count(0)
    # All expected async work has been dispatched to this point; a stale search must
    # never generate a second around request after the new reader has mounted.
    env.page.wait_for_timeout(350)
    assert len(held["page"]) == len(held["search"]) == 1
    assert not env.page.locator(".chat-panel .ntr-search-wrap").count()
    assert ("search", owner[0], "91", "历史命中", "91130") in seen
    assert ("earlier", owner[0], "91", "91130", None) in seen
    assert ("hit-or-later", owner[0], "91", None, "91070") in seen
