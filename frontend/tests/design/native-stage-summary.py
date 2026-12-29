"""Validate both full settings sweeps against one exact native candidate, retaining no fixture text."""
from argparse import ArgumentParser
from pathlib import Path
import json, re, runpy, struct

HERE = Path(__file__).resolve().parent
STAGE = runpy.run_path(str(HERE/"native-stage.browser.py"))
digest = STAGE["digest"]
WIDTHS = ("1390","640","390","320")
STEPS = "tools task-summary files git workflow side subagent debug browser microapp terminal drawer".split()

def read(p):
    return json.loads(p.read_text(encoding="utf-8-sig"))

def identity(args):
    stage = args.stage.resolve(strict=True)
    build = STAGE["receipt"](stage, args.dist.resolve(strict=True), args.sha)
    assert build["kind"]=="desktop-vue" and not build["react"]
    data = read(stage/"candidate.json")
    backend = data["backend"]
    assert backend["kind"]=="rust-only" and backend["checked"] and backend["python"] is False
    assert backend["entries"]==1
    unpacked = stage/"staging/win-unpacked"
    server = "resources/server/chatcoder-native/chatcoder-server-rs.exe"
    required = {"resources/app.asar", "chatcoder-native.exe", server}
    assert required <= set(data["files"])
    for key, meta in data["files"].items():
        file = unpacked/key
        assert file.resolve(strict=True)==file and file.is_relative_to(unpacked)
        assert file.stat().st_size==meta["bytes"] and digest(file)==meta["sha256"],key
    assert data["files"][server]["sha256"]==backend["revision"]
    return dict(build=build,backend=backend,files=data["files"],scripts=STAGE["scripts"](),audit=digest(Path(__file__)))

def dimensions(folder, name, expected):
    assert re.fullmatch(r"[a-z0-9_-]+\.png",name),name
    file = folder/name
    assert file.resolve(strict=True)==file and digest(file)==expected
    with file.open("rb") as stream:
        header = stream.read(24)
    assert header[:8]==b"\x89PNG\r\n\x1a\n"
    return struct.unpack(">II",header[16:24])

def overview(folder, pin, dark):
    folder = folder.resolve(strict=True)
    path = folder/"result.json"
    assert path.resolve(strict=True)==path
    sha = digest(path)
    r = read(path)
    assert r["build"]==pin["build"] and r["scripts"]==pin["scripts"]
    assert r["dark"]==dark and r["level"]==("reduce" if dark else "full")
    assert not r["blocked"] and not r["errors"] and r["steps"]==STEPS
    assert len(r["pages"])==21 and set(r["pages"])==set(STAGE["N"]["SCENES"])
    images = {k:dimensions(folder,k,v) for k,v in r["shots"].items()}
    assert len(images)==len(STEPS)+21*len(WIDTHS)
    metrics = {}
    for key, page in sorted(r["pages"].items()):
        assert page["passed"]==(not page["issues"]) and set(page["widths"])==set(WIDTHS)
        hover, keyboard = page["control"]["hover"], page["control"]["keyboard"]
        assert hover["hover"] and keyboard["focus"]
        anim = [page[phase]["longestMs"] for phase in ("entry","action")]
        if dark and max(anim)>1.1:
            assert not page["passed"] and any(e[0]=="reduced" for e in page["issues"])
        metrics[key] = dict(passed=page["passed"],issues=page["issues"],focusRing=keyboard["visible"],hoverHit=hover["hit"],focusHit=keyboard["hit"],
            eventMaxMs=anim, activeAtSample=[len(page[phase]["running"]) for phase in ("entry","action")])
        if not page["passed"]:
            metrics[key]["failedMotion"]=[e for k in ("entry","action") for e in page[k]["events"]
                if e["event"].endswith("end") and e["elapsed"]>1.1]
        views = []
        for w in WIDTHS:
            s = page["widths"][w]
            assert images[f"{key}-{w}.png"]==(int(w),s["height"]) and s["host"]==key
            clipped = max(b["clip"] for b in s["bounds"]["children"])
            offset = max(abs(c["scrolled"]) for c in s["bounds"]["containers"])
            assert s["overflow"]<=1 and clipped<=1.2 and offset<=1
            views.append(dict(theme=s["theme"],font=s["tokens"]["--ui-font-size"],title=s["title"]["font"],
              weight=s["title"]["weight"],icon=s["glyph"]["w"],stroke=s["stroke"],gap=s["rhythm"],alignment=s["align"],
              radius=s["button"]["radius"] if s["button"] else None,overflow=s["overflow"],clip=clipped,
              small=s["small"],disabled=s["disabled"],inset=s["bodyInset"]))
        metrics[key]["views"]=views
    assert digest(path)==sha
    assert r["passed"]==all(p["passed"] for p in metrics.values())
    return dict(passed=r["passed"],report=sha,folder=folder.name,steps=STEPS,shots=len(images),widths=WIDTHS,pages=metrics)

def run(a):
    assert __debug__ and re.fullmatch("[a-f0-9]{64}",a.sha)
    pin = identity(a)
    out = dict(scope="Chromium offline fixtures; static hash checks only for ASAR and Rust. Not an Electron E2E.",
        **pin, light=overview(a.light,pin,False), dark=overview(a.dark,pin,True))
    assert identity(a)==pin
    out["passed"]=out["light"]["passed"] and out["dark"]["passed"]
    assert a.keep_failure or out["passed"],"negative result; use --keep-failure for a failing receipt"
    assert a.out.resolve().parent.name=="design" and a.out.suffix==".json"
    with a.out.open("x",encoding="utf8") as f:
        json.dump(out,f,ensure_ascii=False,separators=(",",":"))
        f.write("\n")
    print(a.out,digest(a.out),out["passed"],flush=True)
    if not out["passed"]: raise SystemExit("Negative audit retained; inspect pages with passed=false")

if __name__=="__main__":
    cli = ArgumentParser()
    for x in ("stage","dist","sha","light","dark","out"):
        cli.add_argument(x,type=str if x=="sha" else Path)
    cli.add_argument("--keep-failure",action="store_true",help="Save failed observations too; exit status stays nonzero")
    run(cli.parse_args())
