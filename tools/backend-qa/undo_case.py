"""仅在本轮两个独立临时根比对预检、消息回滚、文件撤销和失败补偿。"""
from contextlib import closing
from hashlib import sha1
import json
import sqlite3


def insert(c,sid,tid,text):
    user=c.execute("INSERT INTO messages(session_id,turn_id,sender_type,msg_type,content,token_usage,deleted) VALUES(?,?,'user','text',?,0,0)",
        (sid,tid,json.dumps({"text":text,"attachments":[],"refs":[{"kind":"file","value":"qa.md"}]}))).lastrowid
    c.execute("INSERT INTO turns(id,session_id,user_message_id,status,token_usage,started_at,inherited) VALUES(?,?,?,'completed',0,CURRENT_TIMESTAMP,0)",
        (tid,sid,user))
    c.execute("INSERT INTO turn_snapshots(session_id,turn_id,user_message_id,file_list,new_files,rolled_back) VALUES(?,?,?,'[]','[]',0)",(sid,tid,user))
    c.execute("INSERT INTO messages(session_id,turn_id,sender_type,msg_type,content,token_usage,deleted) VALUES(?,?,'agent','text',?,0,0)",
        (sid,tid,json.dumps({"text":"ack"})))


async def verify(req,root,db,label,url):
    assert root.name=="diff" and root.parent.name.startswith("chatcoder-synthetic-")
    assert db.resolve().is_relative_to(root) and db.name in {"qa_bench.db","candidate.db"}
    assert label in ("Python","Rust")
    folder=root/("rollback-"+label)
    folder.mkdir()
    async def new(title):
        session=await req("POST","sessions",{"project_id":1,"title":title})
        return session["id"]
    plain=await new("消息回滚")
    sid=await new("预览")
    msg=await new("不回填")
    with closing(sqlite3.connect(db)) as c,c:
        for key in (plain,sid,msg):
            c.execute("UPDATE sessions SET worktree_path=?,shared_context=? WHERE id=?",
                (str(folder),json.dumps({"summary":"stale","preserve":"yes"}),key))
        insert(c,sid,50101,"测试")
        insert(c,sid,50102,"后续测试")
        insert(c,plain,50103,"保留")
        insert(c,plain,50104,"恢复我")
        insert(c,plain,50105,"稍后")
        insert(c,msg,50106,"不回填")
        def add(tid,path,op,old,new):
            h=lambda txt:sha1(txt.encode()).hexdigest() if txt is not None else None
            c.execute("""INSERT INTO rollback_writes(session_id,turn_id,tool,path,binary,op,old_content,new_content,before_hash,after_hash)
                         VALUES(?,?,'edit',?,0,?,?,?,?,?)""",(sid,tid,path,op,old,new,h(old),h(new)))
        add(50101,"multi.txt","modify","初始","中间")
        add(50101,"made.txt","create",None,"new")
        add(50101,"gone.txt","delete","gone",None)
        add(50101,"changed.txt","modify","old","saved")
        add(50101,"gap.txt","modify","old","step-1")
        add(50102,"multi.txt","modify","中间","最终")
        add(50102,"gap.txt","modify","step-2","latest")
        add(50102,"absent.txt","modify","old","missing")
        add(50102,"reborn.txt","delete","old",None)
        c.execute("UPDATE turn_snapshots SET new_files=? WHERE turn_id=50102",(json.dumps(["unrecorded.txt"]),))
        c.execute("INSERT INTO memory_entries(session_id,turn_id,text,kind,usage_count,scope,candidate) VALUES(?,50105,'temporary','fact',0,'session',0)",(plain,))
        c.execute("INSERT INTO file_reviews(turn_id,path,reviewed) VALUES(50104,'qa',1)")
    files={"multi.txt":"最终","made.txt":"new","changed.txt":"manual","gap.txt":"latest",
           "reborn.txt":"external","unrecorded.txt":"external"}
    for name,text in files.items():
        (folder/name).write_bytes(text.encode())
    async def preview(tid):
        return await req("GET",f"turns/{tid}/rollback_preview")
    first=await preview(50101)
    assert first.get("affected")==dict(messages=4,tasks=0),first
    by_name={item["path"]:item for item in first["files"]}
    assert by_name["multi.txt"]["before"]=="最终" and by_name["multi.txt"]["after"]=="初始"
    assert by_name["made.txt"]["action"]=="delete" and by_name["gone.txt"]["after"]=="gone"
    assert {row["path"] for row in first["conflicts"]}=={"reborn.txt","absent.txt","gap.txt","changed.txt","unrecorded.txt"}
    await preview(50102)
    assert {p.name:p.read_bytes().decode() for p in folder.iterdir()}==files
    for tid in (198,999998):
        await preview(tid)
        await req("POST",f"turns/{tid}/rollback")
    assert (await preview(50104))["files"]==[]
    reply=await req("POST","turns/50104/rollback")
    assert reply.get("rolled_back_msgs")==4 and reply["user_message"]=="恢复我",reply
    await preview(50105)
    await req("POST","turns/50104/rollback")
    second=await req("POST","turns/50106/rollback?restore_to_composer=false")
    assert second["user_message"] is None and second["user_refs"] is None
    with closing(sqlite3.connect(db)) as c:
        assert c.execute("SELECT count(*) FROM messages WHERE session_id=? AND NOT deleted",(plain,)).fetchone()==(2,)
        assert c.execute("SELECT count(*) FROM turn_snapshots WHERE session_id=? AND rolled_back",(plain,)).fetchone()==(2,)
        assert c.execute("SELECT count(*) FROM turns WHERE session_id=? AND status='rolled_back'",(plain,)).fetchone()==(2,)
        assert c.execute("SELECT count(*) FROM memory_entries WHERE session_id=?",(plain,)).fetchone()==(0,)
        assert c.execute("SELECT count(*) FROM file_reviews WHERE turn_id=50104").fetchone()==(0,)
        assert json.loads(c.execute("SELECT shared_context FROM sessions WHERE id=?",(plain,)).fetchone()[0])=={"preserve":"yes"}
    # 明确限制在本轮两个独立临时根目录，验证执行、冲突及 SQL 提交失败补偿。
    await req("POST","turns/50101/revert_files")
    await req("POST","turns/50101/revert_files?turn_ids=50102")
    await req("POST","turns/50103/revert_files")
    await req("POST","turns/50104/revert_files")
    await req("POST","turns/999998/revert_files")
    await req("POST","turns/198/revert_files")
    with closing(sqlite3.connect(db)) as c,c:
        insert(c,sid,50107,"新轮")
        add(50107,"created.txt","create",None,"new")
        add(50107,"edited.txt","modify","original","updated")
        add(50107,"deleted.txt","delete","prior",None)
        c.execute("INSERT INTO file_reviews(turn_id,path,reviewed) VALUES(50107,'edited.txt',1)")
    created=folder/"created.txt"
    edited=folder/"edited.txt"
    deleted=folder/"deleted.txt"
    created.write_bytes(b"new")
    edited.write_bytes(b"external")
    conflict=await req("POST","turns/50107/revert_files")
    assert conflict["error"]["detail"]["code"]=="conflict",conflict
    assert created.read_bytes()==b"new" and edited.read_bytes()==b"external" and not deleted.exists()
    edited.write_bytes(b"updated")
    if label=="Rust":
        # 只在此临时库注入审计失败；不把此单端验证计入差分。
        with closing(sqlite3.connect(db)) as c,c:
            c.execute("CREATE TRIGGER qa_reject_revert BEFORE INSERT ON audit_logs WHEN NEW.action='revert_files' BEGIN SELECT RAISE(ABORT,'fixture'); END")
        try:
            import httpx
            async with httpx.AsyncClient(trust_env=False,timeout=5) as direct:
                failed=await direct.post(url+"/api/turns/50107/revert_files")
                assert failed.status_code==409,(failed.status_code,failed.text)
            assert created.read_bytes()==b"new" and edited.read_bytes()==b"updated" and not deleted.exists()
            assert not list(folder.glob(".chatcoder-undo-*"))
            with closing(sqlite3.connect(db)) as c:
                assert c.execute("SELECT count(*) FROM rollback_writes WHERE turn_id=50107").fetchone()==(3,)
        finally:
            with closing(sqlite3.connect(db)) as c,c:
                c.execute("DROP TRIGGER qa_reject_revert")
    result=await req("POST","turns/50107/revert_files")
    assert result.get("restored")==2 and result.get("deleted")==1,result
    assert not created.exists() and edited.read_bytes()==b"original" and deleted.read_bytes()==b"prior"
    assert not list(folder.glob(".chatcoder-undo-*"))
    with closing(sqlite3.connect(db)) as c,c:
        assert c.execute("SELECT count(*) FROM file_reviews WHERE turn_id=50107").fetchone()==(0,)
        assert c.execute("SELECT count(*) FROM rollback_writes WHERE turn_id=50107").fetchone()==(0,)
        assert c.execute("SELECT count(*) FROM messages WHERE turn_id=50107 AND NOT deleted").fetchone()==(2,)
        insert(c,sid,50108,"允许部分")
        add(50108,"partial.txt","modify","first","second")
        add(50108,"preserved.txt","modify","start","end")
    partial=folder/"partial.txt"
    preserved=folder/"preserved.txt"
    partial.write_bytes(b"second")
    preserved.write_bytes(b"changed elsewhere")
    result=await req("POST","turns/50108/revert_files?allow_partial=true")
    assert result["restored"]==1 and result["skipped"]==1,result
    assert partial.read_bytes()==b"first" and preserved.read_bytes()==b"changed elsewhere"
    assert not list(folder.glob(".chatcoder-undo-*"))
    await req("POST","turns/50108/revert_files")
