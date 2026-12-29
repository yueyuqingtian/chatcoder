"""每项清理只对本次隔离后端新建的空项目/会话执行，不使用用户库。"""

async def verify(req,root):
    assert root.name=="diff" and root.parent.name.startswith("chatcoder-synthetic-")
    path=root/"archive-qa"
    path.mkdir(exist_ok=True)
    sample=path/"qa.txt"
    sample.write_text("Preserve this file",encoding="utf8")
    one=await req("POST","projects",{"path":str(path),"name":"归档样本"})
    pid=one["id"]
    async def session(name):
        return (await req("POST","sessions",{"project_id":pid,"title":name}))["id"]
    sid=await session("可恢复")
    assert await req("DELETE",f"sessions/{sid}")=={"ok":True}
    assert (await req("GET",f"sessions/{sid}"))["status"]=="archived"
    await req("DELETE",f"sessions/{sid}?permanent=true")
    await req("DELETE",f"sessions/{sid}?permanent=true")
    await req("GET",f"sessions/{sid}")
    await req("DELETE","sessions/999")
    await req("DELETE","projects/999")
    await req("POST","archive/purge",{})
    await req("POST","archive/purge",{"project_ids":[999,999,990],"session_ids":[995,995]})
    sid=await session("父级")
    child=await req("POST",f"sessions/{sid}/side-sessions")
    assert child["side_parent_id"]==sid
    result=await req("POST","archive/purge",{"session_ids":[sid,sid,999]})
    assert result["deleted_sessions"]==2
    await req("GET",f"sessions/{child['id']}")
    await session("随项目清理")
    out=await req("DELETE",f"projects/{pid}")
    assert out["deleted_sessions"]==1 and out["deleted_projects"]==1
    await req("GET",f"projects/{pid}")
    assert sample.read_text(encoding="utf8")=="Preserve this file"
