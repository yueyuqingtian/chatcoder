"""V60 ordinary Vue source fixture. Intercepts local in-memory Blob downloads; no real file or service writes."""
from pathlib import Path
import re
import runpy

from playwright.sync_api import Error

root_dir=Path(__file__).resolve().parent.parent
shared=runpy.run_path(str(root_dir/"design"/"entry_matrix.py"))
expect=shared["expect"]
stamp=1791000000000
rooms=[
    dict(id=61,project=2,title="历史档案甲",updated=300,running=False,waiting=False,archived=False,
         members=[dict(agent="chatcoder",name="PRIVATE_ACCOUNT_NAME",model="m",effort="normal")]),
    dict(id=62,project=1,title="历史档案乙",updated=100,running=False,waiting=False,archived=False,
         members=[dict(agent="chatcoder",name="PRIVATE_ACCOUNT_NAME",model="m",effort="normal")]),
]
markers=("PRIVATE_QUEUE","PRIVATE_APPROVAL","PRIVATE_TOOL","PRIVATE_ACCOUNT_NAME","PRIVATE_PATH",
         "PRIVATE_MODEL_NAME","PRIVATE_DRAFT","PRIVATE_OUTLINE","PRIVATE_RUNNING","PRIVATE_FOREIGN")
unsafe='<img src="https://never.invalid/beacon">\n![external](https://never.invalid/beacon)'


def turn(rid,text,job_status="done",**fields):
    return dict(dict(id=rid,prompt=text,running=False,started=stamp+rid,
         resources={"file":"PRIVATE_PATH"},
         approval_note={"id":"p","label":"PRIVATE_APPROVAL","detail":{}},
         jobs=[dict(agent="chatcoder",state=job_status,stage="",text=f"可见的回答 #{rid}",
                    account_id="PRIVATE_ACCOUNT_NAME",model_name="PRIVATE_MODEL_NAME",
                    files=["PRIVATE_PATH"],tools=[{"args":"PRIVATE_TOOL"}])]),**fields)


def snapshot(rounds,more=False,**fields):
    return dict(dict(rounds=rounds,more=more,queue=[dict(id="q",prompt="PRIVATE_QUEUE",targets=["chatcoder"]) ]),**fields)


def api(c,method,path,args,_request):
    if method!="GET":return None
    if path=="/api/projects":
        p=shared["project"]
        return [p,dict(p,id=2,name="第二项目",path="D:/fixture/second")]
    if path.endswith("/files/search"): return []
    if path=="/api/collaboration/rooms":return rooms
    if path=="/api/collaboration/rooms/61/outline":
        assert args=={}
        return [dict(id=204,prompt="PRIVATE_OUTLINE",started=stamp+204)]
    if path=="/api/collaboration/rooms/61":
        if args.get("after")=="204":
            assert args==dict(after="204",before="205",limit="1")
            return snapshot([turn(204,"PRIVATE_OUTLINE")])
        if args.get("before")=="300":
            assert args==dict(before="300",limit="50")
            return snapshot([turn(209,"已载入的较早轮")],more=True)
        assert not args,args
        return snapshot([turn(300,"当前可见\n"+unsafe),turn(302,"PRIVATE_RUNNING",job_status="running",
                             pending={"id":"live","label":"PRIVATE_APPROVAL","detail":{}})],more=True)
    if path=="/api/collaboration/rooms/62":
        assert not args,args
        return snapshot([turn(401,"PRIVATE_FOREIGN",room_id=61)],project_id=2)
    return None


def scenario(c):
    if c.legacy:return
    p=c.page
    p.evaluate("""() => {
      const create=URL.createObjectURL.bind(URL),revoke=URL.revokeObjectURL.bind(URL);
      const click=HTMLAnchorElement.prototype.click, snapshots=new Map();
      window.__roomDownloads=[];
      URL.createObjectURL=(blob)=>{
        const url=create(blob);
        if(blob.type.startsWith("text/markdown")) snapshots.set(url,{blob,revoked:false});
        return url;
      };
      URL.revokeObjectURL=url=>{
        const entry=snapshots.get(url);
        if(entry)entry.revoked=true;
        revoke(url);
      };
      HTMLAnchorElement.prototype.click=function(){
        const entry=snapshots.get(this.href);
        if(!entry)return click.call(this);
        entry.filename=this.download;
        window.__roomDownloads.push(entry);
        void entry.blob.text().then(text=>{entry.text=text;});
      };
    }""")
    root=p.locator('[data-plugin="rooms"]')
    export=root.get_by_role("button",name="导出已加载历史",exact=True)
    draft=root.get_by_role("textbox",name="协作任务",exact=True)
    pending=[]
    pending_refresh=[]
    waiting_next_a=False

    def defer(route):
        nonlocal waiting_next_a
        u=route.request.url
        if "before=209" in u:
            assert "limit=50" in u and route.request.method=="GET"
            pending.append(route)
        elif waiting_next_a and u.endswith("/api/collaboration/rooms/61"):
            waiting_next_a=False
            pending_refresh.append(route)
        else:
            route.fallback()

    p.route(re.compile(r"/api/collaboration/rooms/61(?:\?|$)"),defer)

    def wait(items):
        for _ in range(100):
            if items:return
            p.wait_for_timeout(30)
        assert False,"expected held room read"

    def release(route,payload):
        try: route.fulfill(json=payload)
        except Error: assert route.request.failure is not None

    def choose(title):
        root.locator("article").filter(has_text=title).get_by_role("button",name="打开",exact=True).click()

    p.keyboard.press("Control+k")
    field=p.get_by_role("dialog",name="查找任务、操作和文件").get_by_role("combobox")
    expect(field).to_be_focused()
    field.fill("协作")
    p.get_by_role("option",name="协作",exact=True).click()
    choose("历史档案甲")
    expect(export).to_have_text("导出已加载历史 · 1")
    draft.fill("PRIVATE_DRAFT")
    root.get_by_role("button",name="更早的对话",exact=True).click()
    expect(export).to_have_text("导出已加载历史 · 2")
    root.get_by_role("button",name="历史大纲",exact=True).click()
    root.get_by_role("button",name="查看轮次 #204",exact=True).click()
    expect(root.get_by_role("region",name="只读历史轮次 #204")).to_contain_text("PRIVATE_OUTLINE")
    room_reads=lambda: [receipt for receipt in c.requests if receipt[1].startswith("/api/collaboration/rooms")]
    requests=room_reads()
    export.click()
    p.wait_for_function("window.__roomDownloads[0]?.text")
    download=p.evaluate("()=>{const {filename,text}=window.__roomDownloads[0];return {filename,text};}")
    assert download["filename"]=="chatcoder-room-61-history.md"
    assert "已加载历史 2 轮" in download["text"] and "## 轮次 #209" in download["text"] and "## 轮次 #300" in download["text"]
    assert "\n    <img" in download["text"] and "\n    ![external]" in download["text"]
    for marker in markers:assert marker not in download["text"],marker
    p.wait_for_function("window.__roomDownloads[0]?.revoked===true")
    assert room_reads()==requests,room_reads()[len(requests):]
    expect(draft).to_have_value("PRIVATE_DRAFT")
    root.get_by_role("button",name="关闭历史",exact=True).click()
    root.get_by_role("button",name="更早的对话",exact=True).click()
    wait(pending)
    root.get_by_role("button",name="全部协作",exact=True).click()
    choose("历史档案乙")
    expect(root.locator("[data-round='401']")).to_be_visible()
    expect(export).to_be_disabled()
    root.get_by_role("button",name="全部协作",exact=True).click()
    waiting_next_a=True
    choose("历史档案甲")
    wait(pending_refresh)
    expect(export).to_be_disabled()
    release(pending[0],snapshot([turn(199,"PRIVATE_FOREIGN")]))
    expect(export).to_be_disabled()
    release(pending_refresh[0],snapshot([turn(300,"新核对的甲轮")]))
    expect(export).to_have_text("导出已加载历史 · 1")
    export.click()
    p.wait_for_function("window.__roomDownloads[1]?.text")
    text=p.evaluate("window.__roomDownloads[1].text")
    assert "新核对的甲轮" in text and "PRIVATE_FOREIGN" not in text and "旧" not in text
    expect(draft).to_have_value("PRIVATE_DRAFT")
    assert all(method=="GET" for method,_,_ in c.requests)


if __name__=="__main__":
    shared["run"]({"room-history-export":(scenario,api)})
