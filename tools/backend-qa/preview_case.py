"""只访问本次独立的合成目录。核验字节范围、URI、多段上传、目录和来源。"""
import re
import subprocess
import time
from urllib.parse import quote,urlencode
from routes_report import note


def seed(root):
    assert root.name=="diff" and root.parent.name.startswith("chatcoder-synthetic-")
    workspace=root/"workspace"
    assert workspace.resolve().parent==root and (workspace/".git").is_dir()
    staged=workspace/"comparison synthetic.txt"
    staged.write_bytes(b"new version")
    subprocess.run(["git","-C",str(workspace),"add","--",staged.name],check=True,capture_output=True,timeout=20)
    staged.write_bytes(b"working revision")
    target=root/"uploads"/"1234567890abcdef"
    target.mkdir(parents=True,exist_ok=True)
    (target/"qa.txt").write_text("Synthetic QA",encoding="utf8")
    (target/"sample.docx").write_bytes(b"not docx")
    from tables_case import seed as tables_seed
    tables_seed(root)
    from slides_case import seed as slides_seed
    slides_seed(root)


async def verify(req,ac,root,rows,trace):
    base="source=project&project_id=1&session_id=1&path="
    sample=base+"AGENTS.md"
    from tables_case import verify as tables_verify
    await tables_verify(req)
    from slides_case import verify as slides_verify
    await slides_verify(req)
    compare="preview/comparison?"
    path=compare+"project_id=1&room_id=77&path="
    enabled=path+"comparison%20synthetic.txt"
    assert await req("GET",enabled+"&staged=1",reps=0)=={"before":None,"after":"new version",
             "path":"comparison synthetic.txt","deleted":False,"truncated":False}
    assert await req("GET",enabled,reps=0)=={"before":"new version","after":"working revision",
             "path":"comparison synthetic.txt","deleted":False,"truncated":False}
    for suffix in ("w0/c0.ts","w0/c0.ts&staged=true","AGENTS.md","absent-preview.txt",".git/HEAD",
                   "w0","w0/c0.ts&staged=bogus",""):
        await req("GET",path+suffix,reps=0)
    for other in ("project_id=2&room_id=77&path=AGENTS.md","project_id=1&room_id=99&path=x","project_id=1&room_id=77"):
        await req("GET",compare+other,reps=0)
    for endpoint in ["location","resource","stat","text","content"]:
        await req("GET","preview/"+endpoint+"?"+sample)
    await req("GET","preview/children?"+base+"w0")
    for path in ["stat?"+base+"unknown.md","resource?"+base+"w0","stat?"+base+"w0",
                 "text?"+base+"w0","children?"+sample,"content?"+base+"w0",
                 "children?"+base+"w0&depth=0","resource?"+base+"unknown.md",
                 "text?"+base+"w0%2FCLAUDE.md&relative=c0.ts",
                 "text?"+sample+"&relative=GEMINI.md","stat?source=project&project_id=1",
                 "resource?source=project&session_id=999","resource?source=project&session_id=1&project_id=2",
                 "location?source=local_ref&session_id=1&"+urlencode({"path":str(root/"workspace"/"AGENTS.md")}),
                 "text?source=collaboration&room_id=900&project_id=1&path=a",
                 "text?source=collaboration&session_id=1",
                 "stat?source=upload&file_id=1234567890abcdef&filename=qa.txt",
                 "text?source=upload&file_id=1234567890abcdef&filename=qa.txt",
                 "content?source=upload&file_id=1234567890abcdef&filename=sample.docx",
                 "text?source=upload&file_id=1234567890abcdef&filename=gone.txt",
                 "text?source=attachment&session_id=1&message_id=101&file_id=1234567890abcdef",
                 "location?source=attachment&session_id=1&message_id=101&file_id=1234567890abcdef&relative=qa.txt",
                 "location?source=attachment&session_id=1&message_id=999&file_id=1234567890abcdef",
                 "resource?source=attachment&session_id=1&message_id=101","resource?source=no&session_id=1"]:
        await req("GET","preview/"+path)
    assert await req("GET","uploads/1234567890abcdef/qa.txt")=="Synthetic QA"
    await req("GET","uploads/1234567890abcdef/gone.txt")
    content="preview/content?"+sample
    r=await ac.get(content,headers={"range":"bytes=1-5"})
    assert r.status_code==206 and r.content==b"ynthe" and r.headers["content-range"]=="bytes 1-5/12"
    assert "no-cache" in r.headers["cache-control"] and r.headers["x-content-type-options"]=="nosniff"
    assert "sandbox" in r.headers["content-security-policy"]
    for name,body in [("英文 QA+.txt",b"qa"),("sample.png",b"synthetic"),("large.txt",b"q"*(10*1024*1024+1))]:
        start=time.perf_counter()
        r=await ac.post("upload",files={"file":(name,body,"application/octet-stream")})
        elapsed=1000*(time.perf_counter()-start)
        answer=r.json()
        if len(body)>10*1024*1024:
            assert r.status_code==413
        else:
            assert r.status_code==200
            key=answer["file_id"]
            assert re.fullmatch("[a-f0-9]{16}",key)
            assert answer["filename"]==name and answer["size"]==len(body)
            assert answer["url"]==f"/api/uploads/{key}/{quote(name)}"
            assert answer["path"]==f"{key}/{name}"
            assert (root/"uploads"/key/name).read_bytes()==body
            assert (await ac.get(answer["url"][5:])).content==body
            answer={k:v.replace(key,"<id>") if isinstance(v,str) else v for k,v in answer.items()}
        key=f"{len(rows)+1} POST upload"
        rows[key]=[r.status_code,answer]
        note(trace,key,"POST","upload",r,[elapsed])
