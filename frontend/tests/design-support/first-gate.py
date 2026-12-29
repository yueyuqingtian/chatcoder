"""同一普通构建的首次上手闸门；仅使用内存里的项目、模型、选择器与会话。
python -B -X utf8 frontend/tests/design-support/first-gate.py DIST NEW_OUT --full --jobs 2
python -B -X utf8 frontend/tests/design-support/first-gate.py --verify DIST COMPLETED_OUT
"""
from argparse import ArgumentParser
from hashlib import sha256
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path
import json
import sys

if not __debug__:raise SystemExit("需要保留断言")
NAME="first-provider"
CASES={
    "new":(NAME,"--fresh"),
    "recover":(NAME,"--fresh","--retry"),
    "short":(NAME,"--fresh","--retry","--height","500","--width","320","390"),
    "existing":(NAME,"--width","390","1390"),
}
BASE=["draft","empty","supplier","connected","jump","model"]
PICK="/api/utils/pick-directory"


def read(path):
    return json.loads(path.read_text(encoding="utf8"))


def inspect(folder):
    name=folder.name
    fresh=name!="existing"
    retry=name in ("recover","short")
    widths={"short":[320,390],"existing":[390,1390]}.get(name,[320,390,640,1390])
    required=BASE+(["retry"] if retry else [])+["ready","returned"]
    if fresh:required.extend(["folder","project","workspace"])
    required.append("first")
    expected=["/api/providers","/api/models"]+(["/api/models"] if retry else [])
    if fresh:expected.extend([PICK,PICK,"/api/projects"])
    expected.extend(["/api/sessions","/api/turns"])
    records={}
    for width in widths:
        data=read(folder/f"{width}.json")
        assert data["width"]==width
        assert data["height"]==(500 if name=="short" else 760 if width<800 else 900)
        assert data["writes"]==expected and not data["errors"]
        assert data["provider"]==10 and data["model"]==9001
        assert data["singleSend"] and data["draftKept"]
        if fresh:assert data["project"]==73 and data["pickCanceled"]
        views=data["views"]
        assert list(views)==required
        if retry:
            assert data["pendingBlocked"] and data["retry"]
            assert views["retry"]["feedback"]
        assert views["returned"]["focus"]=="TEXTAREA"
        scrolled=[]
        for stage,row in views.items():
            assert (folder/f"{width}-{stage}.png").is_file()
            assert row["overflow"]<=1 and row["width"]==width and not row.get("oldToast")
            if stage=="first":continue
            assert row["inside"] and row["hit"] and min(row["w"],row["h"])>=24
            if not row["immediate"]:
                assert (folder/f"{width}-{stage}-before.png").is_file()
                scrolled.append(stage)
        assert "jump" not in scrolled
        records[width]=dict(height=data["height"],scrolled=scrolled)
    return dict(samples=len(required)*len(widths),singleSends=len(widths),records=records)


def load_gate():
    path=Path(__file__).with_name("ordinary-gate.py")
    spec=spec_from_file_location("chatcoder_first_cli",path)
    if not spec or not spec.loader:raise ImportError(path)
    g=module_from_spec(spec)
    spec.loader.exec_module(g)
    g.ALL=CASES
    g.SMOKE={"short":CASES["short"]}
    g.FIXTURES=("design-support/first-gate.py","design-support/ordinary-gate.py",
                "models/fixture.py","sessions.browser.py","workbench.browser.py")
    original=g.evidence
    def bound(folder,log):
        result=original(folder,log)
        try:inspect(folder)
        except (AssertionError,KeyError,TypeError) as exc:
            raise ValueError("首次配置或恢复语义不完整") from exc
        hashes={file.name:g.digest(file) for file in sorted(folder.glob("*.json"))}
        result["evidence"]=sha256((result["evidence"]+":"+json.dumps(hashes,sort_keys=True)).encode()).hexdigest()
        return result
    g.evidence=bound
    return g


def verify(dist,folder):
    g=load_gate()
    gate=read(folder/"gate.json")
    assert gate["mode"]=="full" and gate["passed"] and gate["unchanged"] and gate["inputsUnchanged"]
    assert gate["build"]==g.manifest(dist) and gate["inputs"]==g.inputs()
    assert gate["planned"]==list(CASES) and set(gate["results"])==set(CASES)
    cases={}
    for name,(script,*flags) in CASES.items():
        row=gate["results"][name]
        source=g.HERE/(script+".browser.py")
        assert row["passed"] and row["scriptUnchanged"] and row["code"]==0
        assert row["script"]==source.relative_to(g.REPO).as_posix()
        assert row["digest"]==g.digest(source) and row["args"]==flags
        proof=g.evidence(folder/name,folder/(name+".log"))
        assert all(row[k]==v for k,v in proof.items())
        cases[name]=dict(**proof,**inspect(folder/name))
    return dict(build=gate["build"],gate=g.digest(folder/"gate.json"),inputs=gate["inputs"],
                seconds=gate["seconds"],jobs=gate["jobs"],cases=cases,
                **{k:sum(v[k] for v in cases.values()) for k in ("screenshots","samples","singleSends")})


if __name__=="__main__":
    if sys.argv[1:2]!=["--verify"]:
        raise SystemExit(load_gate().main())
    cli=ArgumentParser()
    cli.add_argument("dist",type=Path)
    cli.add_argument("folder",type=Path)
    opts=cli.parse_args(sys.argv[2:])
    print(json.dumps(verify(opts.dist,opts.folder),ensure_ascii=False))
