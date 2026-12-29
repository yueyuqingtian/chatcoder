"""只测合成消息页：两组本地 API 同读一个 WAL，逐字节对照所有游标与预算边界。"""
import argparse
from contextlib import closing, ExitStack
import json
from pathlib import Path
import runpy
import sqlite3
import tempfile
from time import perf_counter_ns

CORE=runpy.run_path(str(Path(__file__).resolve().with_name("bench-python-history.py")))
HISTORY=CORE["HISTORY"]
SERVICE=CORE["service"]
STAMP={
    "services/message_window.py":"71271b5f9888c394a5c04ee3c65aa3c663e06f7df357052fa2af3c05e2674afe",
    "services/message_history.py":"72b64ed01824acf3367dde37cad229ca7f8f58dcd4322abfd7c7b2a7a15b1d6a",
}
STAMP_115={
    "services/message_window.py":"86aeda64fa3163b06159b4c6db65dc21c50e71eb22686ace41970953cae533c9",
    "services/message_history.py":"8947129f9b029b3c5920af731a1fb7ee0be43bd19209d4b4c34a7c521e9e456e",
}
BASE="/api/turns/sessions/1/messages/page"
CASES={"tail":"limit=200","thread":"thread_id=7&limit=40","empty":"thread_id=770",
       "before":"before_id=1000&limit=32","after":"after_id=1050&limit=17",
       "around":"around_id=1024&limit=33","wide":"around_id=500&limit=200",
       "boundary":"around_id=0","single":"around_id=100&limit=1",
       "turn":"turn_id=10&limit=50","missing_turn":"turn_id=20",
       "prior":"before_id=1","end":"after_id=999999","tool":"after_id=1300&limit=3",
       "subzero":"thread_id=0","bad":"limit=201","multi":"before_id=1&after_id=0",
       "missing_session":"?", "oversize":"thread_id=8&limit=200",
       "overleft":"thread_id=8&around_id=99004&limit=8",
       "overright":"thread_id=8&after_id=99000&limit=2",
       "system":"before_id=301&limit=12","deleted":"thread_id=99&after_id=12&limit=10"}
HOT=("tail","before","around","thread","tool")
EXTRA_115={"larges":"thread_id=9&limit=200","many":"thread_id=11&limit=200",
           "nosystem":"thread_id=12&limit=200","interleaved":"thread_id=11&around_id=120900&limit=95"}
ERRORS={"multi":400,"bad":422,"boundary":422,"missing_turn":404,"missing_session":404}


def fixture(db,extended=False):
    with closing(sqlite3.connect(db)) as c,c:
        c.execute("UPDATE messages SET sender_type='system' WHERE id=21")
        c.execute("UPDATE messages SET turn_id=11 WHERE id BETWEEN 213 AND 300")
        c.execute("UPDATE messages SET sender_type='system' WHERE id=213")
        c.execute("UPDATE messages SET turn_id=12 WHERE id BETWEEN 231 AND 267")
        c.execute("UPDATE messages SET sender_type='system' WHERE id=231")
        c.execute("UPDATE messages SET turn_id=12 WHERE id=296")
        c.execute("UPDATE messages SET content=? WHERE id=296",
                  [json.dumps({"text":"测试","wide":2**85,"attachments":[{},{"path":"x/共用.json"}]})])
        for n,count in enumerate((8,1200000,7,520000,620000,16), 99000):
            c.execute("""INSERT INTO messages (
                    id,session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted
                    ) VALUES (?,1,12,8,'agent','text',?,0,0)""",(n,json.dumps({"text":"x"*count})))
        c.execute("""INSERT INTO messages (id,session_id,thread_id,sender_type,msg_type,content,token_usage,deleted)
                      VALUES (99100,1,99,'agent','text','{}',0,1)""")

        if not extended:
            return
        payload=json.dumps({"text":"跨页🙂" * 42000},ensure_ascii=False)
        sql="""INSERT INTO messages (
                id,session_id,turn_id,thread_id,sender_type,msg_type,content,token_usage,deleted
                ) VALUES (?,1,?,?,?,'text',?,0,?)"""
        c.executemany(sql,((100000+i,121,9,"agent",payload,0) for i in range(96)))
        small=json.dumps({"text":"x"*400})
        for t,start in ((11,120000),(12,160000)):
            def scoped():
                for i in range(12000):
                    # Eight interleaved turns can all begin outside the selected window.
                    role="system" if t==11 and (i<8 or i%137==0) else "agent"
                    yield (start+i,200+i%8,t,role,small,int(i==3))
            c.executemany(sql,scoped())


def read(client,key,expected=None):
    query=CASES[key] if key in CASES else EXTRA_115[key]
    url=(BASE.replace("/1/","/99/") if key=="missing_session" else BASE+"?"+query)
    start=perf_counter_ns()
    res=client.get(url)
    elapsed=(perf_counter_ns()-start)/1e6
    assert res.status_code==ERRORS.get(key,200),(key,res.status_code,res.text[:90])
    assert float(res.headers["x-process-time-ms"])>=0
    if expected is not None:
        assert res.content==expected[key],(key,"响应字段、顺序或字节不同")
    return res.content,elapsed


def run(root,args):
    with HISTORY["make_db"](root,args.rows,0) as (db,ids), ExitStack() as stack:
        extended=getattr(args,"extended",False)
        stamp=STAMP_115 if extended else STAMP
        keys=(*CASES,*EXTRA_115) if extended else tuple(CASES)
        hot=(*HOT,"larges","many","nosystem") if extended else HOT
        fixture(db,extended)
        def lane(name,source):
            return stack.enter_context(SERVICE(db,name,source,stamp=stamp,extras=(),flat=True))
        a,af=lane("A",args.before)
        b,bf=lane("B",args.after)
        original={}
        for key in keys:
            original[key]=read(a,key)[0]
            read(b,key,original)
        assert not json.loads(original["deleted"])["items"]
        assert [r["id"] for r in json.loads(original["overright"])["items"]]==[99001]
        assert [r["id"] for r in json.loads(original["system"])["context"]]==[213,231]
        assert [r["id"] for r in json.loads(original["tool"])["context"]]==[1299,21]
        assert json.loads(original["thread"])["items"]
        assert len(json.loads(original["tail"])["items"])==200
        if extended:
            assert len(json.loads(original["larges"])["items"])==2
            assert [m["id"] for m in json.loads(original["many"])["context"]]==[
                120000+i for i in range(8) if i!=3]
            assert not json.loads(original["nosystem"])["context"]
        batches=[]
        lanes=[("A",a),("B",b),("B",b),("A",a)]
        if getattr(args,"interleaved",False):
            samples=[{key:[] for key in hot} for _ in lanes]
            for _ in range(args.rounds):
                for key in hot:
                    for index,(_,client) in enumerate(lanes):
                        samples[index][key].append(read(client,key,original)[1])
            for (tag,_client),record in zip(lanes,samples,strict=True):
                row={"lane":tag}
                row.update({key:HISTORY["summary"](record[key]) for key in hot})
                batches.append(row)
        else:
            for tag,client in lanes:
                row={"lane":tag}
                for key in hot:
                    values=[read(client,key,original)[1] for _ in range(args.rounds)]
                    row[key]=HISTORY["summary"](values)
                batches.append(row)
        with closing(sqlite3.connect(db)) as c,c:
            c.execute("UPDATE messages SET content=? WHERE id=296",[json.dumps({"text":"变更后"})])
            c.execute("UPDATE messages SET deleted=1 WHERE id=294")
            assert c.execute("PRAGMA integrity_check").fetchall()==[("ok",)]
            assert not c.execute("PRAGMA foreign_key_check").fetchall()
        current=read(a,"system")[0]
        assert current!=original["system"] and current==read(b,"system")[0]
        return {"files":{"A":af,"B":bf},"rows":args.rows,"cases":len(keys),"identical":True,
                "bytes":{k:len(original[k]) for k in hot},"fresh":True,"samples":batches}


def main():
    if not __debug__:
        raise SystemExit("请启用断言")
    cli=argparse.ArgumentParser()
    cli.add_argument("--before",type=Path,required=True)
    cli.add_argument("--after",type=Path)
    cli.add_argument("--extended",action="store_true",help="以 114 副本为旧基线，增加大正文与交错多轮窗口")
    cli.add_argument("--rows",type=int,default=8192,choices=(2048,8192,32768))
    cli.add_argument("--rounds",type=int,default=20,choices=range(1,101))
    cli.add_argument("--interleaved",action="store_true",help="针对同机负载变化，按每次请求交错而非整组执行")
    args=cli.parse_args()
    with tempfile.TemporaryDirectory(prefix="chatcoder-synthetic-batch-") as name:
        print(json.dumps(run(Path(name).resolve(),args),separators=(",",":")))


if __name__=="__main__":
    main()
