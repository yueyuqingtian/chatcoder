"""两个后端均仅处理专属非终态脏数据或只读负例，不触发真实任务。"""
from contextlib import closing
from pathlib import Path
import sqlite3

async def verify(req,db,root):
    assert root.parent.name.startswith("chatcoder-synthetic-") and root.name=="diff"
    assert Path(db).resolve().is_relative_to(root.resolve())
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("INSERT INTO agents(id,session_id,turn_id,kind,name,status) VALUES(9821,1,1,'sub','QA','running')")
        c.execute("INSERT INTO tasks(id,session_id,turn_id,kind,is_hidden,title,agent_id,status,priority,token_usage) VALUES(9821,1,1,'step',0,'QA',9821,'in_progress',1,0)")
    await req("POST","turns/1/tasks/9821/retry")
    await req("POST","turns/2/tasks/9821/retry")
    await req("POST","turns/999/tasks/99999/retry")
    for session,agent,healed in [(2,9821,False),(1,9821,True),(1,9821,False),(1,99991,False)]:
        reply=await req("POST",f"turns/sessions/{session}/subagents/{agent}/cancel")
        assert reply=={"result":"not_found","healed":healed},reply
    with closing(sqlite3.connect(db)) as c:
        row=c.execute("SELECT t.status,t.note,a.status FROM tasks t JOIN agents a ON t.agent_id=a.id WHERE t.id=9821").fetchone()
        assert row==("cancelled","已手动终止子代理","terminated"),row
