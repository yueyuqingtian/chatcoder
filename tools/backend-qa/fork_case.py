"""测试用快照严格在合成库中创建。校验分支截止、历史可读、历史不可执行与重试幂等。"""
import json
import re

def seed(c):
    c.execute("INSERT INTO turns(id,session_id,user_message_id,status,token_usage) VALUES(701,24,7101,'completed',42),(702,24,7105,'interrupted',10)")
    c.execute("INSERT INTO rollback_writes(session_id,turn_id,tool,path,binary,call_key) VALUES(24,701,'qa','QA.txt',0,'fixture')")
    c.execute("INSERT INTO tasks(session_id,turn_id,kind,is_hidden,title,agent_id,status,priority,token_usage) VALUES(24,701,'unit',0,'分支任务',701,'completed',1,2)")
    c.execute("INSERT INTO agents(id,session_id,turn_id,kind,name,status) VALUES(701,24,701,'sub','测试助手','done')")
    for offset,(who,kind,payload,aid) in enumerate([
        ("user","text",{"text":"起点"},None),
        ("agent","tool_call",{"call_key":"fixture","tool":"qa","args":{"number":99}},701),
        ("agent","tool_result",{"call_key":"fixture","tool":"qa","output":"ok"},701),
        ("agent","text",{"text":"完整回答","message_id":7101,"agent_id":701},None),
        ("user","text",{"text":"不应复制"},None),
    ]):
        c.execute("INSERT INTO messages(id,session_id,turn_id,thread_id,sender_type,sender_id,msg_type,content,token_usage,deleted) VALUES(?,24,?,?,?,?,?,?,7,0)",
                  (7101+offset,701 if offset<4 else 702,aid,who,aid,kind,json.dumps(payload)))
    c.execute("UPDATE sessions SET shared_context=? WHERE id=24",(json.dumps({"compactions":[{"summary_message_id":7104,"shadowed_ids":[7101]}]}),))


async def verify(req):
    await req("POST","sessions/999/fork")
    await req("POST","sessions/24/fork",{"request_id":"a"*81})
    empty=await req("POST","sessions/23/fork")
    assert empty["fork_info"]["copied_turns"]==0
    partial=await req("POST","sessions/1/fork")
    assert partial["fork_info"]["excluded_incomplete"] and partial["fork_info"]["copied_turns"]>0
    parent=24
    for level in range(2):
        tag={"request_id":"fixture-"+str(level)}
        uri=f"sessions/{parent}/fork"
        child=await req("POST",uri,tag)
        assert child["fork_info"]["copied_turns"]==1 and child["fork_parent_id"]==parent
        assert child["id"]==(await req("POST",uri,tag))["id"]
        parent=child["id"]
        h=await req("GET",f"sessions/{parent}/fork-history")
        assert len(h["writes"])==len(h["tasks"])==len(h["agents"])==1
        assert h["agents"][0]["agent_id"]==-1 and h["tasks"][0]["id"]==-1
        assert h["agents"][0]["message_count"]==2 and h["agents"][0]["inherited"]
        assert re.fullmatch(r"fork_[a-f0-9]{32}",h["writes"][0]["call_key"])
        turns=await req("GET",f"turns/sessions/{parent}")
        assert len(turns)==1 and turns[0]["inherited"]
        await req("GET",f"turns/sessions/{parent}/messages")


def effects(c):
    copied=c.execute("SELECT id FROM sessions WHERE fork_request_id LIKE 'fixture-%' ORDER BY id").fetchall()
    assert len(copied)==2
    keys=set()
    for sid, in copied:
        history=c.execute("SELECT id,content FROM messages WHERE session_id=? ORDER BY id",(sid,)).fetchall()
        assert len(history)==4
        values=[json.loads(content) for _,content in history]
        assert all(v["fork_history"] for v in values)
        assert values[-1]["agent_id"]==-1 and values[-1]["message_id"]==history[0][0]
        assert values[1]["args"]["number"]==99
        key=values[1]["call_key"]
        assert key==values[2]["call_key"] and key not in keys
        keys.add(key)
        data,shared=c.execute("SELECT fork_snapshot,shared_context FROM sessions WHERE id=?",(sid,)).fetchone()
        assert key==json.loads(data)["writes"][0]["call_key"]
        assert json.loads(shared)["compacted_ids"]==[history[0][0]]
        for table in ("tasks","agents","rollback_writes","workflow_runs"):
            assert not c.execute(f"SELECT count(*) FROM {table} WHERE session_id=?",(sid,)).fetchone()[0]
