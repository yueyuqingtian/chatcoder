"""只在合成盘符替身内定位/浏览。不要在未隔离的服务上运行。"""
from urllib.parse import urlencode


async def verify(req,root):
    assert root.name=="diff" and root.parent.name.startswith("chatcoder-synthetic-")
    folder=root/"project-dirs"
    if not folder.exists():
        for name in ("Alpha","abc","日本語","$hidden",".tmp"):
            (folder/name).mkdir(parents=True)
        (folder/"note.txt").write_text("fixture",encoding="utf8")
        mirror=root/"search-other/project-dirs"
        mirror.mkdir(parents=True)
        (mirror/"abc").mkdir()
    path="utils/browse-dirs?"
    for options in ({"path":str(folder)},{"path":str(folder),"show_hidden":1},{"path":str(folder),"show_hidden":"bad"},
                    {"path":str(folder/"missing")},{"path":str(folder/"note.txt")}):
        got=await req("GET",path+urlencode(options))
        if options=={"path":str(folder)}:assert [v["name"] for v in got["entries"]]==["abc","Alpha","日本語"]
    for args in ("","?name=","?name=bad%3Akey","?name=project-dirs","?name=project-dirs&children=abc,note.txt","?name=project-dirs&children=none"):
        result=await req("GET","utils/resolve-dir"+args)
        if args.endswith("abc,note.txt"):assert len(result["candidates"])==1
    for query in ("","?session_id=1","?session_id=unknown"):
        await req("GET","diagnostics/context"+query)
