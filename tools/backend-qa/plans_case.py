"""手工合成提案，双端负例+拒绝分支；不启动模型或更改权限。"""
from contextlib import closing
from pathlib import Path
import json
import sqlite3

async def verify(req,db,root):
    assert root.parent.name.startswith("chatcoder-synthetic-") and root.name=="diff"
    assert Path(db).resolve().is_relative_to(root.resolve())
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("INSERT INTO sessions(id,project_id,title,status,pinned,permission_mode,last_prompt_tokens,goal_status,goal_turns_used) VALUES(9826,1,'QA','active',0,'plan',0,'none',0)")
        c.execute("INSERT INTO turns(id,session_id,inherited,status,plan_status,token_usage) VALUES(9826,9826,0,'awaiting_confirmation','proposed',0)")
        c.execute("INSERT INTO turns(id,session_id,inherited,status,plan_status,token_usage) VALUES(9827,9826,1,'awaiting_confirmation','proposed',0)")
        c.execute("INSERT INTO tasks(id,session_id,turn_id,kind,is_hidden,title,status,priority,token_usage) VALUES(9826,9826,9826,'step',0,'QA','proposed',1,0)")
    for k,body in [(1,False),(9988,False),(9827,False),(9826,False),(9826,False),(9826,True)]:
        result=await req("POST",f"turns/{k}/plan/confirm",{"accepted":body})
        if k==9826 and result.get("ok"):
            assert result=={"ok":True,"mode":"cancelled","permission_mode":None}
    with closing(sqlite3.connect(db)) as c:
        assert c.execute("SELECT status,plan_status FROM turns WHERE id=9826").fetchone()==("cancelled","cancelled")
        assert c.execute("SELECT status FROM tasks WHERE id=9826").fetchone()==("cancelled",)
        assert c.execute("SELECT status,plan_status FROM turns WHERE id=9827").fetchone()==("awaiting_confirmation","proposed")
        assert c.execute("SELECT permission_mode FROM sessions WHERE id=9826").fetchone()==("plan",)
        result=c.execute("SELECT content FROM messages WHERE session_id=9826 AND turn_id=9826 AND msg_type='plan'").fetchall()
        assert len(result)==1 and json.loads(result[0][0])["plan_status"]=="cancelled",result
