"""项目文件变更只在新建的独立合成项目中运行，不使用用户资料及系统回收站。"""



async def verify(req,root):
    assert root.name=="diff" and root.parent.name.startswith("chatcoder-synthetic-")
    work=root/"workspace"
    rel="QA 文件测试"
    folder=work/rel
    assert not folder.exists() and work.is_dir()
    async def op(name,**payload):
        return await req("POST","projects/1/files/"+name,payload)
    await op("create",path=rel,type="dir",session_id=1)
    src=rel+"/目录/a.txt"
    await op("create",path=src,type="file",content="内容🧭")
    assert (work/src).read_text(encoding="utf8")=="内容🧭"
    await op("create",path=src,type="file")
    await op("create",path=src,type="file",session_id=999)
    await op("create",path="",type="file")
    await op("duplicate",path=src)
    await op("duplicate",path=src,session_id=1)
    await op("duplicate",path=src,dst=src)
    await op("duplicate",path=rel+"/目录",dst=rel+"/另存")
    assert (folder/"另存"/"a_copy_2.txt").read_bytes()==(work/src).read_bytes()
    await op("rename",src=src,dst=src)
    await op("rename",src=src,dst=rel+"/长度 b.txt")
    await op("rename",src=src,dst=rel+"/空.txt")
    await op("rename",src=rel+"/另存",dst=rel+"/另存/子文件夹")
    await op("delete",path=src,permanent=True)
    await op("delete",path=rel,permanent=True)
    assert folder.exists()
    await op("delete",path=rel+"/长度 b.txt",permanent=True)
    assert not (folder/"长度 b.txt").exists()
    await op("delete",path=rel,permanent=True,recursive=True)
    assert not folder.exists()
