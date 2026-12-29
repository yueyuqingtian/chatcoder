"""逐入口差异审查：独立读取真正分支、适配器和视图。人工分类不是按文件名算迁移率。
在仓库根运行 python -B -X utf8 frontend/tests/design-support/surface-map.py；仅输出 JSON，无文件写入或业务请求。
"""
from pathlib import Path
from hashlib import sha256
from collections import Counter
import json
import re

if not __debug__:raise SystemExit("需要断言")
ROOT=Path(__file__).resolve().parents[3]
CONFIG="client/src/components/settings/index.tsx"
PANEL="client/src/components/panel/RightPanel.tsx"
PLUG="client/src/plugins/"
SETTINGS=[["general","General","混","常规表单、代理及上下文","DisplayExtension 扩展位","createPortal(<DisplayExtension"],
          ["appearance","Appearance","混","主题、排版与交互","Dada 预览","createPortal(<Dada"],
          ["models","Models","混","供应商目录、模型列表及编辑、扫描、批量","ProviderConnection、账号凭据、供应商外框、删除确认","createPortal(<ProviderConnection"],
          ["extensions","Installed","混","已安装目录、筛选、详情、仓库、插件清单","InstalledDialogs、微应用设置、确认和插件详情外壳","<InstalledDialogs"],
          ["subagents","Subagents","混","成员与能力设置","ModelPicker 经 React 根挂载","<ModelPicker"],
          ["workflows","Workflows","主","并发、步骤、运行配置","已注册读写接口","<NaiveHost"],
          ["collaboration","Collaboration","混","协作分区与基础设置","QuotaSettings、RoleManagerPanel 宿主及其 Vue 子视图","root.render("],
          ["rules","Rules","主","规则编辑与项目选择","当前项目、读写接口","<NaiveHost"],
          ["hooks","Hooks","主","钩子配置","配置读取、保存","<NaiveHost"],
          ["policy","Policy","混","策略与解释设置","ModelPicker 经 React 根挂载","<ModelPicker"],
          ["scheduled","Schedule","主","任务日程与模板","独立自动化页另用 PageShell","<NaiveHost"],
          ["memory","Memory","主","记忆列表及编辑","数据接口及项目状态","<NaiveHost"],
          ["usage","Usage","主","统计与记录","查询接口","<NaiveHost"],
          ["index","Index","主","索引管理","项目路径与任务接口","<NaiveHost"],
          ["worktrees","Worktrees","混","工作树列表与操作","MergeDialog 另挂，合并流程另验","<MergeDialog"],
          ["diagnostics","Diagnostics","主","诊断设置及状态","数据接口；非右栏调试页","<NaiveHost"],
          ["archive","Archive","主","归档记录与操作","数据接口与恢复回调","<NaiveHost"],
          ["pets","Pets","主","桌宠设置","桌面 API；无桥网页不代表桌宠窗口","<NaiveHost"],
          ["desktop","Desktop","主","电脑操控配置","设置写入，不调用真桌面操控","<NaiveHost"],
          ["about","About","混","版本信息和更新选项","AppLogo、ReleaseNotesView、UpdateProgress","root.render("],
          ["playground","Playground","主","乐园画布及交互","图标与本地主题值","<NaiveHost"]]
PANELS=[["task-summary","TaskSummary","主","任务摘要、状态、变更行","useSummaryData 保留数据生命周期","h(TaskSummary"],
        ["browser","Browser","混","标签、导航、工具、收藏","BrowserHost 管理真实浏览器生命周期及页面","<BrowserHost"],
        ["terminal","Terminal","局","空态、连接状态、错误和重试","useTerminalHost 挂载 xterm 及会话","useTerminalHost(props)"],
        ["files","Files","混","树视窗行、搜索、工具栏、预览头、创建表单","SharedFiles、Monaco 正文与差异、菜单/IO","<SharedFiles"],
        ["subagent","Subagent","混","代理状态、空态及补充指令","PluginSlot message-flow","<PluginSlot"],
        ["debug","Diagnostics","主","调试操作、活动、断点、会话及分页和键盘导航","DebugPanel 负责数据、连接和原回调","h(DiagnosticsView,{model})"],
        ["workflow","Workflow","混","运行清单、入口、摘要、步骤","WorkflowPanel 管理运行及模板、尝试记录","<Host"],
        ["side","Side","混","会话条、上下文、空态与引用选择","MessageFlow / ComposerCore、删除确认","<MessageFlow"],
        ["git","Git","混","版本控制列表、操作区及分区","DiffView、GitPrompts 及命令","createPortal("],
        ["microapp","MicroApp","局","空态与打开独立窗口","MicroAppPanel 负责应用宿主与真实执行","<Host"]]
files={}
cache={}


def source(rel):
    if rel not in cache:
        path=ROOT/rel
        assert path.resolve(strict=True).is_relative_to(ROOT)
        data=path.read_bytes()
        files[rel]=sha256(data).hexdigest()
        cache[rel]=data.decode("utf-8-sig")
    return cache[rel]


def point(rel,needle):
    page=source(rel)
    assert needle in page,(rel,needle)
    return rel+":"+str(page[:page.index(needle)].count("\n")+1)


# 125 普通包侧栏/搜索的真实顺序，非 PANELS 原字面量排列。
INDEX_125 = [
    ("general","常规","basic","GeneralPanel","standard",False),
    ("appearance","外观","basic","AppearancePanel","standard",False),
    ("pets","宠物","basic","PetsPanel","standard",False),
    ("desktop","电脑操控","agent","DesktopPanel","standard",False),
    ("models","模型设置","basic","ModelsPanel","wide",True),
    ("memory","记忆","agent","MemoryPanel","standard",True),
    ("extensions","拓展","agent","InstalledPanel","wide",True),
    ("subagents","智能体","agent","SubagentsPanel","wide",False),
    ("workflows","工作流","agent","WorkflowSettingsPanel","standard",False),
    ("collaboration","协作模式","agent","CollaborationSettingsPanel","standard",False),
    ("rules","AI 规则","agent","RulesPanel","standard",False),
    ("hooks","钩子","agent","HooksPanel","standard",False),
    ("policy","执行策略","agent","PolicyPanel","wide",False),
    ("scheduled","自动化","data","ScheduledPanel","standard",False),
    ("usage","使用统计","data","UsagePanel","xwide",False),
    ("index","索引库","data","IndexLibraryPanel","standard",False),
    ("worktrees","工作树","data","WorktreesPanel","standard",False),
    ("diagnostics","诊断","data","DiagnosticsPanel","standard",False),
    ("archive","归档恢复","data","ArchivedPanel","standard",False),
    ("about","关于","basic","ClassicAbout","standard",False),
    ("playground","嗒嗒乐园","data","PlaygroundPanel","wide",False),
]


def settings_catalog():
    """辨认两代宿主，逐行检查新清单关联。混搭、重复、漏项或错接旧页不能通过。"""
    page=source(CONFIG)
    classic=re.findall(r"^  (\w+): \{ Comp: ",page,re.M)
    modern=re.findall(r"^  (\w+): screen\(\{",page,re.M)
    assert bool(classic)!=bool(modern),"设置配置未识别或有重复来源"
    if classic:
        assert len(classic)==len(set(classic))
        return {key:dict(layout="inline",label=re.search(r'key: "'+key+r'", label: "([^"]+)"',page).group(1))
                for key in classic}
    assert modern==[entry[0] for entry in INDEX_125],modern
    assert re.search(r'get\("legacy"\)\s*===\s*"1"',page)
    assert 'SettingEntry' in page and "function screen(" in page
    for marker in ["current = link(vue), classic = link(legacy)", "fallback ? classic : current",
                   "source.retry", "Object.keys(PANELS)",
                   "{ label, group, keywords } = PANELS[key]", "settingsPlugins.get(tab)"]:
        assert marker in page,marker
    assert "setFallback(true)" in page or ("setAlternate(true)" in page and "initialLegacy !== alternate" in page)
    groups=re.findall(r"^  (\w+): screen\(\{(.*?)^  \}\),?\s*$",page,re.M|re.S)
    assert len(groups)==len(modern)
    panels={key:name for key,name,*_ in SETTINGS}
    table={}
    for (key,body),entry in zip(groups,INDEX_125):
        expected,label,group,old,width,fill=entry
        assert expected==key and key not in table
        assert re.findall(r'label:\s*"([^"]+)"',body)==[label],key
        assert re.findall(r'group:\s*"([^"]+)"',body)==[group],key
        words=re.findall(r'keywords:\s*"([^"]+)"',body)
        assert len(words)==1 and words[0].strip(),key
        assert re.findall(r'width:\s*"([^"]+)"',body)==([] if width=="standard" else [width]),key
        assert bool(re.search(r'\bfill:\s*true\b',body))==fill,key
        assert re.findall(r'vue:\s*\(\)\s*=>\s*import\("([^"]+)"\)',body)==["../../plugins/settings/"+panels[key]],key
        assert re.findall(r'legacy:\s*\(\)\s*=>\s*import\("([^"]+)"\)',body)==["./"+old],key
        assert re.search(r'default:\s*\w+\.'+old+r'\b',body),key
        legacy="client/src/components/settings/"+old+".tsx"
        assert (ROOT/legacy).is_file(),legacy
        if key=="about":point(legacy,"export function ClassicAbout")
        table[key]=dict(layout="manifest", label=label, legacy=point(CONFIG,'import("./'+old+'")'),
                        group=group, width=width, fill=fill, keywordsSha256=sha256(words[0].encode()).hexdigest())
    return table


def settings_search():
    """菜单与页头对应同一项目；查询不再仅限原中文展示名。"""
    palette="client/src/components/CommandCenter.tsx"
    if "settingTerms(item)" in source(palette):
        helper="client/src/components/settings/SearchIndex.ts"
        anchors=[point(palette,tag) for tag in ["SETTINGS_INDEX.map(", 'label:translate("settings.tab."',
                     "search:settingTerms(item)", "words.every(word => it.search.includes(word))"]]
        anchors+=[point("client/src/plugins/SettingsCatalog.ts","keywords: settingTerms(item)"),
                  point(helper,"label, keywords, translate(tabKey,"),point(helper,"translate(pageKey,")]
    else:
        anchors=[point(palette,part) for part in [
            "SETTINGS_INDEX.map(", "label, keywords, translate(tabKey,", "translate(pageKey,",
            "label: translate(tabKey, language)", "it.search.includes(q)",
        ]]
    i18n=source("client/src/store/locale.ts" if (ROOT/"client/src/store/locale.ts").is_file() else "client/src/store/i18n.ts")
    for key,*_ in SETTINGS:
        for part in ("tab","pt"):
            assert re.search(r'"settings\.'+part+r'\.'+key+r'":\s*\["[^"]+",\s*"[^"]+"\]',i18n),key
    result=dict(links=anchors,aliases=len(SETTINGS)*2)
    if "CommandCenterPort" in source(palette):
        port="client/src/plugins/CommandCenterPort.tsx"
        view="frontend/src/commands/Palette.ts"
        result["workbench.command-center"]=dict(
            primary=[point(palette,"classic() ? ClassicPalette : CommandPalette"),
                     point(palette,"<CommandPreview en="),point(port,'createViews("workbench.command-center"'),
                     point(port,'useView("palette")'),point(port,'useView("preview")'),
                     point(view,"export function commandPalette"),point(view,"h(NButton,"),
                     point(view,"export function filePeek")],
            fallback=point("client/src/components/CommandCenter.Classic.tsx","export function ClassicPalette"),
            host=point(palette,'<Modal.Content className="cmd-center"'),
            scope="Vue 内体、Naive 筛选和只读文件预览；React 持有外层焦点、检索与跳转。")
    return result


def branch(rel,kind,key,name):
    src=source(rel)
    new='import("../../plugins/'+kind+'/'+name+'")'
    offset=src.rindex(new)
    block=src[src.rfind("const ",0,offset):offset]
    if kind=="settings":
        assert 'get("legacy")' in block and '=== "1"' in block
        variable=block.split()[1]
        assert key+": { Comp: "+variable in src,(key,variable)
        legacy=next(iter(re.findall(r'import\("([^"]+)"\)',block)),None)
        if name=="About":
            assert "default:ClassicAbout" in block
            return point(rel,"function ClassicAbout")
        assert legacy and legacy.startswith("./")
        return point(rel,'import("'+legacy+'")')
    assert "panelCompatibility" in block and '"'+key+'":' in src,(key,block)
    previous=re.findall(r'import\("(\.{1,2}/(?:workflow/)?\w+)"\)',block)
    assert previous,(name,block)
    return point(rel,'import("'+previous[-1]+'")')


def view(row,kind,settings):
    key,name,tier,own,boundary,needle=row
    panel=kind=="panels"
    rel=PANEL if panel else CONFIG
    adapter=PLUG+kind+"/"+name+".tsx"
    entry='import("../../plugins/'+kind+'/'+name+'")'
    src=source(adapter)
    assert "<NaiveHost" in src and 'from "vue"' in src,(key,"host")
    mounts=sorted(set(re.findall(r"\b(createPortal|createRoot)\(",src)))
    if tier=="主":assert not mounts,(key,"nested rendering changed")
    imports=re.findall(r'frontend/src/([^"\']+)',src)
    views=[]
    for ref in dict.fromkeys(imports):
        if ref.startswith("core/") or ref=="theme" or ref.endswith(("contract",".css")):continue
        path="frontend/src/"+ref+".ts"
        if not (ROOT/path).is_file():path="frontend/src/"+ref+"/index.ts"
        source(path)
        views.append(path)
    if kind=="settings" and key in ("subagents","policy") and "settingModels" in src:
        assert not mounts and 'from "./modelOptions"' in src,key
        nameview="frontend/src/plugins/"+("team" if key=="subagents" else "policy")+".ts"
        assert nameview in views and "h(SettingsModelPicker," in source(nameview),key
        control="frontend/src/models/SettingsModelPicker.ts"
        options=PLUG+"settings/modelOptions.ts"
        assert "composer-menus/Models" in source(control) and "settingModels" in source(options)
        views.extend([control,options])
        tier="主"
        own+="、Vue 模型选择器"
        boundary="React 提供原有数据和回调；选择器不再创建二次根"
        needle="...settingModels"
    if kind=="settings" and key=="collaboration" and 'import("./RoleDirectory")' in src:
        role=PLUG+"settings/RoleDirectory.ts"
        assert "h(RoleSettings," in source(role) and "<Quota/>" in src and "RoleManagerPanel" not in src
        target="frontend/src/room-roles/Settings.ts"
        source(target)
        views.extend([role,target])
        own="协作分区与基础设置、Vue 角色目录及弹窗"
        boundary="QuotaSettings 账号授权保留原宿主"
    assert views,key
    label=key if panel else settings[key]["label"]
    link=rel+":"+str(source(rel)[:source(rel).rindex(entry)].count("\n")+1)
    return dict(key=key,label=label,adapter=name,tier=tier,own=own,boundary=boundary,entry=link,
                legacy=(None if panel else settings[key].get("legacy")) or branch(rel,kind,key,name),proof=point(adapter,needle),views=views,mounts=mounts)


def build():
    settings=settings_catalog()
    keys=set(settings)
    panel=source(PANEL).split('installGroup("workbench.panels", {',1)[1].split("if (import.meta.hot)",1)[0]
    tools=set(re.findall(r'^[ ]*"([\w-]+)":\s*\(',panel,re.M))
    assert keys=={r[0] for r in SETTINGS} and len(SETTINGS)==len(keys)
    assert tools=={r[0] for r in PANELS} and len(PANELS)==len(tools)
    assert 'installGroup("workbench.settings", PANELS)' in source(CONFIG)
    assert 'get("legacy") === "1"' in source(PANEL)
    entries={key:[view(row,key,settings) for row in rows] for key,rows in (("settings",SETTINGS),("panels",PANELS))}
    report=dict(classification="主: Vue 主体、仍有 React 宿主；混: 主体与子区跨框架；局: 部分控件/状态。不是源码纯度或完成百分比。",
        counts={k:dict(Counter(r["tier"] for r in vals)) for k,vals in entries.items()},**entries)
    report["settingsCatalog"]=settings
    if settings["general"]["layout"]=="manifest":
        report["settingsSearch"]=settings_search()
    report["anchors"]=other()
    report["post119"]=tool_views()
    report["files"]=dict(sorted(files.items()))
    return report

ANCHORS=[["host","client/src/components/ui/NaiveHost.tsx","render(node, el)"],
         ["settings-page","client/src/components/settings/index.tsx","<PageShell"],
         ["legacy-slots","client/src/plugins/builtin.ts","registerPlugin({ id:"],
         ["layout","client/src/plugins/SessionPanelPort.tsx","installGroup(\"workbench.session-layout\""],
         ["tools","client/src/components/chat/toolcard/SessionToolCard.tsx","installGroup(\"workbench.session-panels\""],
         ["tools-git","client/src/components/chat/toolcard/GitToolSection.tsx","GitToolSection"],
         ["tools-others","client/src/components/chat/toolcard/ToolCardSections.tsx","PlanSection"],
         ["tool-heading","client/src/plugins/ToolHeading.tsx","installGroup(\"workbench.tools\""],
         ["tool-settings","client/src/plugins/ToolPreferencesPort.tsx","installGroup(\"workbench.tool-display\""],
         ["project","client/src/components/project/ProjectDialog.tsx","<ProjectFields"],
         ["picker","client/src/plugins/WorkspaceDialogProject.tsx","<NaiveHost"],
         ["roles-nav","client/src/plugins/RoomWorkbench.tsx","installGroup(\"workbench.collaboration.panel\""],
         ["room-files","client/src/components/collaboration/WorkbenchFiles.tsx","import(\"../../plugins/panels/Files\")"],
         ["room-files-legacy","client/src/components/collaboration/WorkbenchFiles.tsx","import(\"../panel/FileTreePanel\")"],
         ["room-git","client/src/components/collaboration/RightWorkbench.tsx","import(\"../../plugins/panels/Git\")"],
         ["debug-port","client/src/components/panel/DebugPanel.tsx","if (content) return content({"],
         ["debug-visible","frontend/src/panels/Diagnostics.ts",'!s.visible ? [] : ['],
         ["terminal-port","client/src/components/panel/TerminalPanel.tsx","function useTerminalHost("],
         ["terminal-late","client/src/components/panel/TerminalPanel.tsx","if (res.id) api?.ptyKill?.(res.id)"],
         ["terminal-fit","client/src/components/panel/TerminalPanel.tsx","term.cols === reportedCols && term.rows === reportedRows"],
         ["file-content","client/src/components/panel/FileTreePanel.tsx","<ResourcePreview"],
         ["file-source","client/src/components/panel/FileTreePanel.Selection.tsx","source:\"collaboration\""],
         ["market","client/src/components/settings/MarketPanel.tsx","import(\"../../plugins/MarketPort\")"],
         ["market-views","client/src/plugins/MarketPort.tsx","<MarketHost"],
         ["database","client/src/components/settings/InstalledDialogs.tsx","<DatabaseConnectionsPanel"],
         ["local","client/src/plugins/LocalExtensionsPort.tsx","workbench.settings.cards"],
         ["dsh","client/src/plugins/settings/CordisDirectory.tsx","workbench.extensions.dsh"],
         ["dsh-ui","client/src/plugins/dsh/Configuration.tsx","<Dialog"],
         ["dsh-reviewed","client/src/plugins/dsh/ReviewedPackages.ts","export const reviewedPackages:"],
         ["dsh-desktop","electron/main.cjs","cordisHost"],
         ["desktop-main","electron/main.cjs","process.resourcesPath, \"frontend\""],
         ["desktop-frontend","package.json","\"from\": \"client/dist\""],
         ["desktop-backend","package.json","\"from\": \"server/dist/chatcoder-server\""],
         ["desktop-native","package.json","\"from\": \"server/dist/chatcoder-native\""],
         ["desktop-vendor","package.json","electron/vendor/integrity.json"],
         ["installer","package.json","\"target\": \"nsis\""],
         ["pack-test","frontend/tests/design-support/ordinary-package.cjs","function checkPackage("],
         ["nsis-test","frontend/tests/design-support/ordinary-payload.py","def verify_paths("],
         ["direct-renderer","frontend/tests/design-support/ordinary-electron.cjs","new BrowserWindow("]]


def other():
    paths={key:point(rel,needle) for key,rel,needle in ANCHORS}
    policies=source("client/src/plugins/dsh/ReviewedPackages.ts")
    paths["reviewedEmpty"]=bool(re.search(r"reviewedPackages:[^=]+=\s*Object.freeze\(\[\]\)",policies))
    paths["desktopResources"]=[s["to"] for s in json.loads(source("package.json"))["build"]["extraResources"]]
    return paths



def tool_views():
    """核对宿主注册、六个真正区域、连接器业务回调及 React 保留分支，不按目录名计数。"""
    base="client/src/components/chat/toolcard/"
    cards=base+"SessionToolCard.tsx"
    hub=PLUG+"SessionPanels.tsx"
    file="frontend/src/plugins/sessionPanels.ts"
    actions="client/src/components/settings/MarketPanel.dialogs.tsx"
    body=source(hub)
    source(file)
    assert "classicPanels" in body and "data-session-panel" in body
    table={}
    for key,legacy,component in [
        ("plan","PlanSection","PlanPort"),("process","ProcessSection","ProcessPort"),
        ("subagent","SubagentSection","AgentPort"),("workflow","WorkflowSection","WorkflowPort"),
        ("bgtask","BgTaskSection","BackgroundPort"),
    ]:
        tag=point(cards,key+": classicPanels ? "+legacy+" : "+component)
        table[key]=[tag,point(hub,"function "+component+"("),point(hub,'mount("'+key+'"')]
    table["git"]=[point(cards,"git: GitToolSection"),point(base+"GitToolSection.tsx","!classicPanels ? <GitRowsPort"),
                  point(hub,'mount("git"')]
    connector=[point(PLUG+"settings/Installed.tsx","render={form=>modal(()=>importForm(form))}"),
        point(PLUG+"MarketPort.tsx","region(()=>importForm("),point(actions,"if(render)return render({which"),
        point("frontend/src/market/Dialogs.ts",'form.which==="connector"'),point(actions,'title="添加连接器"')]
    return dict(sessionPanel=table,connector=connector,
        scope="Six Vue bodies with React shell, including Git popover; connector form has a classic fallback.")


def verify_settings():
    """在内存副本复核八类入口漂移；不写入源码或生成文件。"""
    original=build()
    assert original["settingsCatalog"]["general"]["layout"]=="manifest","该专项要求统一页面清单"
    page=source(CONFIG)
    cases=[
        ("重复键","models: screen({","general: screen({"),
        ("新版错页",'import("../../plugins/settings/Models")','import("../../plugins/settings/General")'),
        ("旧版错页",'import("./ModelsPanel")','import("./AppearancePanel")'),
        ("旧版导出","default: m.ClassicAbout","default: m.GeneralPanel"),
        ("布局退化",'width: "xwide"','width: "wide"'),
        ("索引错名",'label: "模型设置"','label: "浏览"'),
        ("分支反向","fallback ? classic : current","fallback ? current : classic"),
        ("脱离插件组","const settingsPlugins = installGroup","const settingsPlugins = noRegistration"),
    ]
    rejected=[]
    for label,old,new in cases:
        assert old in page,("复核样本需要同步",label)
        cache[CONFIG]=page.replace(old,new,1)
        try:
            build()
        except AssertionError:
            rejected.append(label)
        else:
            raise AssertionError(("未拦住",label))
        finally:
            cache[CONFIG]=page
    assert build()==original
    return dict(settings=len(original["settings"]),rejected=rejected,sha256=files[CONFIG],
                classicAbout=files["client/src/components/settings/ClassicAbout.tsx"])


if __name__=="__main__":
    from argparse import ArgumentParser
    cli=ArgumentParser()
    cli.add_argument("--verify-settings",action="store_true",help="验证统一设置清单并只在内存里模拟八类错接")
    print(json.dumps(verify_settings() if cli.parse_args().verify_settings else build(),ensure_ascii=False))
