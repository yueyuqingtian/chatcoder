"""同版工作台的逐项视觉比对。本地静态图，不读取用户数据或运行外部应用。
仅 141 可用 --rehearsal，明确标注旧失败；其他必须完整通过。
"""
from argparse import ArgumentParser
from pathlib import Path
import re
import runpy
import struct

HERE=Path(__file__).resolve().parent
BOOK=runpy.run_path(str(HERE/"evidence-book.py"))
SCAN=runpy.run_path(str(HERE/"bundle-gate.py"))
SEAL=runpy.run_path(str(HERE/"evidence-seal.py"))
QA=SEAL["QA"]
data=SEAL["data"]
sha=SEAL["sha"]
check=SEAL["check"]

# 固定场景，跨宽可还原不同的菜单打开方式；只把同一状态的两幅做一对。
CHAPTERS=[
("项目与会话",[
    ("newproject","创建项目","entry/workspace/project","create-390 create-320","检查表单、长目录、提交与取消的相对位置。"),
    ("branch","工作树","entry/workspace/worktree","worktree-390 worktree-320","对照分支名称、路径和风险提示。没有创建真实目录。"),
    ("recover","恢复归档","entry/workspace/project","restore","还原前，先读清要回到哪个项目。"),
    ("reuse","复用已有输入","panel/prefill/prefill","1360-tile 1280-full 640-tile 390-menu 320-tile","同一输入在工具、全屏和窄窗入口的保留方式。"),
    ("query","展开输入","panel/prefill/prefill","320-reduced-expanded","小窗减动效，展开后还能看到返回与提交位置。"),
    ("aside","引用到侧边对话","panel/quote/side","docked sheet existing","区分停靠、抽屉和已有内容；不发送真实消息。"),
]),
("文件与面板",[
    ("files","文件树菜单","surface/layout/files","1360x790 960x480 390x640","指针打开文件动作，检查窄窗下首尾命令是否完整。"),
    ("keyboard","文件键盘菜单","reference/file-menu/keyboard","enter","键盘确认后的可见操作与返回位置，未读取真实项目。"),
    ("attach","引用文件","reference/file-reference/files","dock narrow","文件名与会话草稿应能一起阅读，不让文件操作取代发送。"),
    ("tab","浏览器标签","surface/layout/browser","tab","检查当前标签、关闭和关联菜单，不打开真实站点。"),
    ("bookmark","浏览器书签","surface/layout/browser","bookmark","书签动作与标签动作分开查找。"),
    ("connect","连接失败","entry/actions/connector","invalid interrupted","宽窗为无效输入，窄窗为打断；仅模拟连接，不传真实凭证。"),
]),
("流程与拓展",[
    ("flow","工作流","entry/tools/workflow","workflow-1360 workflow-320","核对流程编辑和上一步的可见性。"),
    ("plan","引用到工作流","panel/quote/workflow","docked sheet existing","从正文带入引用时，先看已有文字是否仍可辨认。"),
    ("template","模板空态","entry/tools/presets","empty-1360 empty-320","无可用模板时检查下一步，不替用户发起运行。"),
    ("mini","微应用目录","entry/actions/launcher","microapps-1360 microapps-640 microapps-390 microapps-320","比较应用名称、已选状态和收起入口。没有启动外部应用。"),
    ("catalogue","拓展市场","entry/market/catalogue","installed","当前是已安装筛选；不将列表样式变化当成安装成功。"),
    ("package","导入插件","entry/market/imports","plugin-390 plugin-320","小窗核对插件来源、权限和退出。不执行实际安装。"),
    ("skill","导入技能","entry/market/imports","skill-390 skill-320","比较技能导入的说明、选项和末尾按钮。"),
])]


def verify(root,dist,paper,rehearsal):
    checks=SCAN["plans"]()
    marker=data(root/"bundle.json")
    build=marker["build"]
    assert build=={k:paper[k] for k in ("index","files","treeSha256")}
    if not rehearsal:
        status=SCAN["verify"](checks,dist,root)
        assert status["passed"] and status["build"]==build
        return build
    assert not marker["passed"] and not marker["results"]["desktop"]["passed"]
    for category in ("entry","panel","surface","reference"):
        gate=checks[category]
        tag=marker["results"][category]
        report=root/category/"gate.json"
        assert tag["passed"] and sha(report)==tag["sha256"]
        info=data(report)
        assert info["build"]==build and info["mode"]=="full" and info["passed"] and info["unchanged"]
        assert info["inputs"]==gate.inputs() and info["inputsUnchanged"]
        if category=="surface":
            SCAN["surface_result"](gate,root/category,info)
        if category=="entry":
            SCAN["ENTRY"]["verify"](gate,dist,root/category)
        if category=="panel":
            SCAN["PANEL"]["verify"](gate,dist,root/category,True)
        if category=="reference":
            SCAN["FILES"]["verify"](gate,dist,root/category)
    return build


def collect(root,build):
    pictures={}
    views=[]
    for group,pages in CHAPTERS:
        for key,title,folder,states,look in pages:
            category,test,suffix=folder.split("/")
            path=root/category/test
            matrix=data(path/"matrix.json")
            items=[]
            for name in states.split():
                pair=[]
                dimensions=[]
                for lane,side in [("legacy","legacy"),("new","vue")]:
                    bucket=lane+"-"+suffix
                    run=matrix[bucket]
                    assert run["passed"] and not run["observed"] and not run["qa"] and run["index"]==build["index"]
                    source=check(path/bucket/(name+".png"))
                    raw=source.read_bytes()
                    assert raw.startswith(b"\x89PNG\r\n\x1a\n")
                    w,h=struct.unpack(">II",raw[16:24])
                    assert 300<=w<=1800 and 320<=h<=1280
                    dimensions.append((w,h))
                    filename=f"{side}-{key}-{w}.png"
                    assert filename not in pictures
                    pictures[filename]=raw
                    pair.append(dict(url="proof/"+filename,sha=BOOK["digest"](raw)))
                assert dimensions[0]==dimensions[1]
                items.append(dict(width=w,height=h,pair=pair))
            views.append(dict(key=key,title=title,group=group,look=look,
                              limit="合成工作区 · 两个入口可能共用同一宿主，画面接近不代表功能迁移完成。",views=items))
    assert len(views)==len(set(p["key"] for p in views))==19
    return views,pictures


def create(args):
    if not __debug__ or not re.fullmatch(r"[1-9]\d{1,4}[a-z]?",args.version):
        raise ValueError("只接受数字普通包编号；需保留断言")
    if args.rehearsal and args.version!="141":raise ValueError("预演只限 141")
    root=check(QA/("dec17-full-"+args.version))
    dist=check(SEAL["ROOT"]/f"tmp_workbench_1216_frontcore/prod{args.version}core/dist")
    meta=SEAL["fingerprint"](dist)
    assert meta["sourceSha256"]==args.source.lower()
    build=verify(root,dist,meta,args.rehearsal)
    cases,files=collect(root,build)
    assert SEAL["fingerprint"](dist)==meta
    message=("预演 · 141 尚有 7 组未通过，仅用于定位与比较，不是验收版本。" if args.rehearsal
             else "界面状态样本，不代表已验证真实工作区、外部账号或系统操作。")
    model=dict(version=args.version,build=build,cases=cases,boundary=message,source=meta["sourceSha256"])
    BOOK["render"](model,files,args.label,journey=True)


if __name__=="__main__":
    cli=ArgumentParser()
    cli.add_argument("version")
    cli.add_argument("--source",required=True)
    cli.add_argument("--label",required=True)
    cli.add_argument("--rehearsal",action="store_true")
    create(cli.parse_args())
