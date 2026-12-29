"""Git 本地交互测试。两个后端各自创建一次性仓库，无远程，无用户配置，不读取项目 .git。"""
import subprocess


def command(cwd,*args,success=True):
    assert cwd.parent.name=="git-edits" and cwd.parent.parent.name=="diff" and cwd.parent.parent.parent.name.startswith("chatcoder-synthetic-")
    info=subprocess.run(["git","-C",str(cwd),*args],stdin=subprocess.DEVNULL,capture_output=True,timeout=12)
    assert bool(info.returncode)!=success,args
    return info.stdout.decode("utf8").strip()


async def verify(req,root,lane):
    project=root/"git-edits"
    work=project/lane
    assert not work.exists()
    work.mkdir(parents=True)
    def git(*args,**kw):return command(work,*args,**kw)
    git("init","-q","-b","base")
    for key,val in (("user.name","Synthetic QA"),("user.email","qa@localhost"),("core.autocrlf","false"),("commit.gpgsign","false")):
        git("config","--local",key,val)
    target=work/"sample file.txt"
    target.write_bytes(b"initial\n")
    git("add","--",target.name)
    git("commit","-q","-m","fixture")
    base=git("rev-parse","HEAD")
    project_id=(await req("POST","projects",{"path":str(project),"name":"Git QA"}))["id"]
    params={"project_id":project_id,"repo":lane}
    async def post(op,**kw):
        return await req("POST","git/"+op,{**params,**kw})
    files=[target.name]
    def staged():return git("diff","--cached","--name-only")
    await post("stage",paths=[])
    await post("commit",message="")
    await post("commit",message="empty")
    await post("reset-soft")
    await post("merge/abort")
    await post("stash/push")
    await post("branch",action="delete",name="base")
    target.write_bytes(b"working\n")
    await post("stage",paths=files)
    assert staged()==target.name
    await post("unstage",paths=files)
    assert not staged()
    patch=git("diff","--no-ext-diff","--",target.name)+"\n"
    await post("stage-hunk",patch=patch)
    assert staged()==target.name
    await post("unstage-hunk",patch=patch)
    assert not staged()
    await post("discard",paths=files)
    assert target.read_bytes()==b"initial\n"
    target.write_bytes(b"stashed\n")
    await post("stash/push",message="qa",paths=files)
    assert target.read_bytes()==b"initial\n"
    # 请求标签不包含真实仓库路径；lane 对应用例的记录键固定。
    view=await req("GET",f"git/stash/show?project_id={project_id}&repo={lane}")
    assert view["additions"]==view["deletions"]==1
    await post("stash/apply",index=0)
    assert target.read_bytes()==b"stashed\n"
    await post("stash/drop",index=0)
    assert not git("stash","list")
    await post("stash/push",include_untracked=False)
    await post("stash/pop")
    assert target.read_bytes()==b"stashed\n" and not git("stash","list")
    await post("stage",paths=files)
    ok=await post("commit",message="qa commit")
    assert ok["sha"]==git("rev-parse","--short","HEAD")
    prev=await post("reset-soft")
    assert prev["previous_sha"]==ok["sha"] and git("rev-parse","HEAD")==base
    assert staged()==target.name
    await post("discard",paths=files)
    assert target.read_bytes()==b"initial\n" and not staged()
    await post("branch",action="create",name="feature")
    assert git("branch","--show-current")=="feature"
    target.write_bytes(b"change feature\n")
    git("commit","-qa","-m","feature")
    await post("branch",action="checkout",name="base")
    assert git("branch","--show-current")=="base"
    target.write_bytes(b"change base\n")
    git("commit","-qa","-m","base")
    git("merge","--no-edit","feature",success=False)
    await post("resolve",path=target.name,side="theirs")
    assert target.read_bytes()==b"change feature\n" and not git("ls-files","-u")
    await post("merge/abort")
    assert target.read_bytes()==b"change base\n" and not git("status","--porcelain")
    assert not git("remote")
