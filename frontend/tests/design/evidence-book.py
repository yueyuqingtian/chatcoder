"""plan-20261216-letterpress：只读审稿本。以同一个普通包的兼容/主入口、合成数据生成离线对照页。
只复制校验通过的 PNG，不打包日志、真实项目或绝对路径；不修改产品构建。
"""
from argparse import ArgumentParser
from pathlib import Path
import base64
import hashlib
import json
import re
import runpy
import struct

HERE=Path(__file__).resolve().parent
ROOT=HERE.parents[2]
GATE=runpy.run_path(str(HERE.parent/"design-support"/"ordinary-gate.py"))
COLUMNS=[
    ("基础", [
        ("general","常规","按设置区域定位，检查快捷键和底部收尾项是否容易找。","本机快捷键冲突需在桌面端复核。"),
        ("appearance","外观","比较文字预览与配色选择的距离，切换时能否辨认当前项。","真实显示器色域、缩放未校准。"),
        ("pets","宠物","先看当前桌宠和本地目录，区分已装、可选与失效。","未联网下载或启动桌宠进程。"),
        ("models","模型管理","区分服务商、模型和默认项，检查添加后回到列表的路径。","仅模拟提供方，没有验证真实凭据。"),
        ("about","关于","对照版号、更新来源和更新记录在窄屏的排法。","未下载或执行更新。"),
    ]),
    ("Agent 能力", [
        ("desktop","电脑操控","区分已授权和可用，找到缺少的宿主依赖。","未授予系统权限或接管桌面。"),
        ("memory","记忆","比较长记录、编辑入口和批选状态，确认阅读位置不被挤走。","没有读取或改写个人记忆。"),
        ("extensions","拓展","核对来源、已装状态和多项操作，检查危险操作是否与主操作错开。","未执行真实插件安装。"),
        ("subagents","智能体","从角色名称读到职责和当前状态，再找编辑入口。","未派发真实任务。"),
        ("workflows","工作流","区分配置、预设和单次运行，核对分组与操作区。","这里是设置页，不是执行过程。"),
        ("collaboration","协作模式","检查成员配置、模式选择与状态提示是否同一层级。","未连接多人房间。"),
        ("rules","AI 规则","核对规则层级、适用范围和长路径，定位编辑动作。","未保存实际规则。"),
        ("hooks","钩子","按事件看触发条件、配置内容和启用状态。","没有执行外部脚本。"),
        ("policy","执行策略","对照权限类别、决策标签和筛选，避免把允许与询问混看。","未执行受控操作。"),
    ]),
    ("数据与统计", [
        ("scheduled","自动化","核对任务名、运行状态和下一次触发，观察长标题换行。","未创建或运行真实计划。"),
        ("usage","使用统计","看窄窗内时间范围、表头和单位，检查图表是否横向越界。","合成曲线不代表真实用量或消费。"),
        ("index","索引库","核对目录和索引状态，确认检索与重建操作可区分。","未读取实际工作区。"),
        ("worktrees","工作树","比较路径、分支和关联会话的排版，检查长路径截断。","未操作本地版本库。"),
        ("diagnostics","诊断","从异常条目定位操作，辨别检查与清理。","仅模拟诊断报告。"),
        ("archive","归档恢复","核对当前范围与批选结果，区分恢复和移除。","未操作真实会话。"),
        ("playground","嗒嗒乐园","比较启动入口、已有记录及窄屏控件可见性。","没有验证独立游戏进程。"),
    ])
]
GROUPS={
    "setting":{"models","policy","subagents"},
    "operations":{"workflows","collaboration","scheduled"},
    "registry":{"extensions","hooks","index","rules","worktrees"}
}


def read(p):
    return json.loads(p.read_text(encoding="utf-8-sig"))


def digest(data):
    return hashlib.sha256(data).hexdigest()


def fixture(folder):
    assert folder.is_dir() and folder.is_relative_to(ROOT)
    for dir_ in [folder,*folder.parents]:
        if dir_==ROOT:break
        if dir_.is_symlink() or getattr(dir_,"is_junction",lambda:False)():
            raise ValueError("拒绝链接目录")
    assert folder.resolve()==folder


def sheet(folder,name,build,old):
    fixture(folder)
    path=folder/name
    assert path.resolve()==path
    data=read(path)
    if name=="pair.json":
        assert data["index"]==build["index"] and data["passed"] and not data["errors"]
        assert data["mode"]==("legacy" if old else "after")
        if not old:assert len(set(data["keyboard"]))==10
    else:
        assert data["build"]==build
        assert not data.get("darkPreference",False)
        assert bool(data.get("legacy",False))==old
    return dict(dir=folder,manifest=GATE["digest"](path),shots=data["shots"])


def collect(version,expected,focus=None):
    sysroot=ROOT/"tmp_workbench_1216_designsys"
    matrix=ROOT/f"tmp_workbench_1216_designqa/chatcoder_intqa_1216/dec17-run{version}/matrix"
    dist=ROOT/f"tmp_workbench_1216_frontcore/prod{version}core/dist"
    fixture(dist)
    build=GATE["manifest"](dist)
    assert build["index"]==expected.lower()
    fixture(matrix)
    audit=read(matrix/"result.json")
    assert audit["build"]==build and audit["unchanged"] and audit["complete"]
    failed={key for key,value in audit["results"].items() if not value["passed"]}
    if version=="141":
        assert failed=={"keys-setting"}  # 审稿页已明确告知此异常，不得沿用到其他版
    else:
        assert not failed and audit["allPagesAndActions"] and audit["passed"]
    if focus:
        if not re.fullmatch(re.escape(version)+r"(?:-[a-z0-9]{1,16})?",focus):
            raise ValueError("需使用同版重点回归标签")
        base=sysroot/("dec17-focus-"+focus)
        fixture(base)
        gate=read(base/"gate.json")
        assert gate["build"]==build and gate["unchanged"] and gate["inputsUnchanged"]
        for side,kind in [("old","legacy"),("new","after")]:
            check=gate["results"]["pair-"+side]
            assert check["passed"] and check["args"]==["--mode",kind]
            assert check["script"]=="frontend/tests/design/preferences-pair.browser.py"
            assert check["scriptUnchanged"] and not check["code"]
            proof=GATE["evidence"](base/("pair-"+side),base/("pair-"+side+".log"))
            assert proof["evidence"]==check["evidence"]
        main=[sheet(base/("pair-"+k),"pair.json",build,k=="old") for k in ["old","new"]]
    else:
        main=[sheet(sysroot/f"dec17-pair-{k}-{version}","pair.json",build,k=="old") for k in ["old","new"]]
    support={k:[sheet(matrix/f"legacy-{'registry' if k=='registry' else 'six'}","scenes.json",build,True),
                sheet(matrix/f"light-{k}","scenes.json",build,False)] for k in GROUPS}
    cases=[]
    files={}
    for group,entries in COLUMNS:
        for key,title,look,limit in entries:
            families=[k for k,ids in GROUPS.items() if key in ids]
            sides=support[families[0]] if families else main
            views=[]
            for w in ([1390,850,390,320] if families else [1390,640,320]):
                name=f"{key}-{w}.png"
                pair=[]
                heights=[]
                for side,source in zip(["legacy","vue"],sides):
                    path=source["dir"]/name
                    assert path.is_file() and path.resolve()==path
                    data=path.read_bytes()
                    assert data.startswith(b"\x89PNG\r\n\x1a\n")
                    width,height=struct.unpack(">II",data[16:24])
                    assert width==w and 200<=height<=1800
                    heights.append(height)
                    sha=digest(data)
                    assert source["shots"][name]==sha,path.name
                    rel=f"{side}-{name}"
                    pair.append(dict(url="proof/"+rel,sha=sha))
                    files[rel]=data
                assert len(set(heights))==1,(name,heights)
                views.append(dict(width=w,height=height,pair=pair))
            cases.append(dict(key=key,title=title,group=group,look=look,limit=limit,views=views))
    assert len(cases)==len({c["key"] for c in cases})==21
    assert GATE["manifest"](dist)==build
    result=dict(version=version,build=build,cases=cases)
    if focus:
        seal=sysroot/("dec17-seal-"+focus+".json")
        assert seal.is_file() and seal.resolve()==seal
        signed=read(seal)
        assert signed["version"]==version and signed["focus"]["reportSha256"]==GATE["digest"](base/"gate.json")
        assert all(signed["build"][key]==value for key,value in build.items())
        source=dist.parent/"source.json"
        assert source.resolve()==source and signed["build"]["source.json"]==GATE["digest"](source)
        result["source"]=signed["build"]["sourceSha256"]
    return result,files


def write(args):
    if not __debug__ or not re.fullmatch(r"[1-9][0-9]{1,4}[a-z]?",args.version):
        raise ValueError("指定普通包版号，并保留断言")
    model,files=collect(args.version,args.index_sha,args.focus)
    render(model,files,args.label)


def render(model,files,label,*,journey=False):
    folder=ROOT/"tmp_workbench_1216_designsys"
    fixture(folder)
    if not re.fullmatch(r"[a-z0-9-]{1,32}",label):raise ValueError("仅允许本地目录短名")
    out=folder/(("dec17-tour-" if journey else "dec17-book-")+label)
    out.mkdir(exist_ok=False)
    images=out/"proof"
    images.mkdir()
    for name,data in files.items():
        if not re.fullmatch(r"(?:legacy|vue)-[a-z]+-\d{3,4}\.png",name):raise ValueError(name)
        (images/name).write_bytes(data)
        assert digest(data)==GATE["digest"](images/name)
    css=(HERE/"evidence-book.css").read_text(encoding="utf8")
    js=(HERE/"evidence-book.js").read_text(encoding="utf8")
    model["count"]=len(files)
    payload=json.dumps(model,ensure_ascii=False,separators=(",",":")).replace("<","\\u003c")
    js="const proof="+payload+";\n"+js
    hashed=base64.b64encode(hashlib.sha256(js.encode()).digest()).decode("ascii")
    html=(HERE/"evidence-book.html").read_text(encoding="utf8")
    if journey:
        html=html.replace("设置页","工作台").replace("设置","场景")
        html=html.replace("同一普通构建、同页合成数据、浅色 14px。",
            "同一普通构建与同场景合成数据。个别操作沿用同一宿主，画面相近并非迁移证明。")
    result=html.replace("__STYLE__",css).replace("__JS__",js).replace("__SCRIPT_HASH__",hashed)
    (out/"index.html").write_bytes(result.encode())
    print(len(model["cases"]),len(files),len(result),GATE["digest"](out/"index.html"),flush=True)


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("version")
    cli.add_argument("--label",required=True)
    cli.add_argument("--index-sha",required=True)
    cli.add_argument("--focus",help="取同版 workbench-focus.py 运行目录的编号及可选后缀")
    write(cli.parse_args())
