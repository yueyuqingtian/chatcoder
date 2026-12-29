import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type McpServerOut, type MicroAppOut, type PluginMarketItem } from "../../api/client";
import { useNavIntentStore } from "../../store/navIntent";
import { beginMicroWrite,reloadMicroApps } from "../../store/microapps";
import { describeExtError, useMicroappsExtStore } from "../../store/microappsExt";
import { notify as toast } from "../../store/toast";
import { DSH_SOURCE, useCordisDesk } from "../../plugins/settings/useCordisDesk";
import { SOURCE_LABEL, marketIconOf, notify, reasonText, type InstKind, type Row } from "./InstalledPanel.shared";

import type { CatalogRow } from "../../../../frontend/src/core/inventory";
import { reservedConnector,type DeskConnector } from "../../../../frontend/src/core/deskConnector";
import { verifyLinks } from "./catalogProof";

type Directory = {
  plugin: PluginMarketItem[]; skill: CatalogRow[]; connector: CatalogRow[]; microapp: MicroAppOut[];
};

function useInstalledPanelInventory(ownsInspector=false) {
  const [plugins, setPlugins] = useState<PluginMarketItem[]>([]);
  const [skills, setSkills] = useState<CatalogRow[]>([]);
  const [connectors, setConnectors] = useState<CatalogRow[]>([]);
  /** plan-693-2868（P4b）：微应用走 `/api/microapps`，与前三类不同源（D11：不扩 MarketKind）。 */
  const [microApps, setMicroApps] = useState<MicroAppOut[]>([]);
  /** plan-external-microapps：外置微应用直接订阅 store——拉起 / 停止进程都会改 items，
   *  订阅后行内的「停止进程」图标与状态立刻跟着变，不用整页重新加载。 */
  const extItems = useMicroappsExtStore((s) => s.items);
  const [counts, setCounts] = useState<Record<InstKind, number>>({
    plugin: 0, skill: 0, connector: 0, microapp: 0,
  });
  const [loading, setLoading] = useState(false);
  /** plan-537-2262 S2：三个列表接口各自的失败项（"插件（原因）" 形式）；非空即视为数据不完整 */
  const [loadError, setLoadError] = useState<string[]>([]);
  const [query, setQuery] = useState("");
  // plan-20261009-ui A：输入框「+」浮窗的「管理插件 / 技能 / 连接器」落到这里时预选对应分类（消费一次）
  const [kindFilter, setKindFilter] = useState<"all" | InstKind>(() => useNavIntentStore.getState().takeInstalledKind() ?? "all");
  /** plan-41-226：来源筛选（用户反馈缺筛选）——按分组来源过滤，插件/技能/连接器通用 */
  const [sourceFilter, setSourceFilter] = useState<string>("");
  const [busy, setBusy] = useState<string | null>(null);
  const writing = useRef(false);
  const [activation,setActivation] = useState<Row|null>(null);
  const directory=useRef<Directory>();
  const [dropTarget, setDropTarget] = useState<Row | null>(null);
  /** plan-284-1450：已安装条目详情（此前行不可点，用户无法查看详情与落盘位置） */
  const [detail, setDetail] = useState<Row | null>(null);
  /** 导入 / 安装弹窗：只覆盖插件 / 技能 / 连接器——微应用走「导入 zip 包」的独立通道
   *  （`POST /api/microapps/import`，见 MarketPanel 的「微应用」标签），不混进这三个既有弹窗。 */
  const [dialog, setDialog] = useState<null | "plugin" | "skill" | "connector">(null);
  /** 内置连接器（database）的专属配置面板（plan-41-198：保留原配置能力） */
  const [configServer, setConfigServer] = useState<McpServerOut | null>(null);
  // 两壳各只订阅一次。切换分类不卸载订阅，也不会把第三方插件的计数暂时归零。
  const pluginHost=useCordisDesk(query);
  const dshCount=pluginHost.desk.total;
  /** 技能仓库管理：添加 / 同步 / 按需导入 / 移除（保留现有技能仓库导入方式） */
  const [repoOpen, setRepoOpen] = useState(false);
  const [repos, setRepos] = useState<Array<{ id: string; name: string; url: string; skill_count?: number }>>([]);
  const [repoUrl, setRepoUrl] = useState("");
  const [repoBusy, setRepoBusy] = useState<string | null>(null);
  const [repoSkills, setRepoSkills] = useState<{
    repoId: string;
    skills: Array<{ name: string; display_name?: string; description?: string }>;
  } | null>(null);

  const listRequest=useRef<AbortController>();
  const configRequest=useRef<AbortController>();
  const mounted=useRef(false);
  const openConfig=useCallback(async(row:Row)=>{
    if(row.kind!=="connector"||row.name!=="database"||row.dbId==null)return;
    configRequest.current?.abort();
    const ctrl=configRequest.current=new AbortController();
    try{
      const db=await api.databaseConfiguration(row.dbId,ctrl.signal);
      if(ctrl.signal.aborted||!mounted.current)return;
      if(!db)throw Error();
      setConfigServer(db);
    }catch{
      if(!ctrl.signal.aborted)notify("未能读取数据库连接配置，请刷新目录后重试。");
    }
  },[]);

  // 打开详情后才读取该项的位置。只保留展示用字符串，迟到结果不得串到下一项。
  const key=detail?.key,kind=detail?.kind,id=detail?.dbId,name=detail?.name;
  useEffect(()=>{
    if(ownsInspector||id==null||!name||!(kind==="skill"||kind==="connector"))return;
    const ctrl=new AbortController();
    const read=kind==="skill"?api.skillLocation:api.connectionLocation;
    void read(id,name,ctrl.signal).then(location=>{
      if(!ctrl.signal.aborted&&location)setDetail(prev=>prev?.key===key&&prev?{...prev,path:location}:prev);
    }).catch(()=>{
      if(!ctrl.signal.aborted)notify("未能读取条目位置。");
    });
    return ()=>ctrl.abort();
  },[key,kind,id,name,ownsInspector]);

  const load = useCallback(async (changed?:InstKind) => {
    if(!mounted.current)return;
    listRequest.current?.abort();
    const ctrl=listRequest.current=new AbortController();
    setLoading(true);
    try {
      // 仅在完整、无错误的同页快照上增量刷新。插件会联动改变技能和连接器，手动刷新仍全读。
      // 目录写入已由 transport 失效菜单缓存。它不改变项目、会话、模型或供应商，不触发全局 bootstrap。
      const prev=changed?directory.current:undefined;
      const allLinked=!prev||changed==="plugin";
      const [pl, sk, mc, ma] = await Promise.allSettled([
        allLinked?api.pluginInstalled():prev.plugin,
        allLinked||changed==="skill"?api.skillInventory(ctrl.signal):prev.skill,
        allLinked||changed==="connector"?api.serverInventory(ctrl.signal):prev.connector,
        !prev||changed==="microapp"?reloadMicroApps(changed==="microapp"):prev.microapp,
      ]);
      if(ctrl.signal.aborted)return;
      const failures: string[] = [];
      const plList: PluginMarketItem[] = pl.status === "fulfilled" ? pl.value : [];
      const skList: CatalogRow[] = sk.status === "fulfilled" ? sk.value : [];
      const mcList: CatalogRow[] = mc.status === "fulfilled" ? mc.value : [];
      const maList: MicroAppOut[] = ma.status === "fulfilled" ? ma.value : [];
      if (pl.status === "rejected") failures.push(`插件（${reasonText(pl.reason)}）`);
      if (sk.status === "rejected") failures.push(`技能（${reasonText(sk.reason)}）`);
      if (mc.status === "rejected") failures.push(`连接器（${reasonText(mc.reason)}）`);
      if (ma.status === "rejected") failures.push(`微应用（${reasonText(ma.reason)}）`);
      setPlugins(plList);
      setSkills(skList);
      setConnectors(mcList);
      setMicroApps(maList);
      // plan-external-microapps：外置微应用清单由主进程扫目录得到，与后端库不同源。
      // 它读不到时不影响上面四类——但要在失败汇总里说清楚，否则用户会以为外置的丢了。
      const extStore = useMicroappsExtStore.getState();
      if (extStore.available && (!prev || changed==="microapp")) {
        await extStore.load(true);
        if(ctrl.signal.aborted)return;
        const after = useMicroappsExtStore.getState();
        if (after.error) failures.push(`外置微应用（${describeExtError(after.error)}）`);
      }
      const extCount = useMicroappsExtStore.getState().items.length;
      setCounts({
        plugin: plList.length, skill: skList.length, connector: mcList.length,
        microapp: maList.length + extCount,
      });
      const next={plugin:plList,skill:skList,connector:mcList,microapp:maList};
      directory.current=failures.length?undefined:next;
      setLoadError(failures);
      if (failures.length) notify(`拓展列表加载失败：${failures.join("；")}`);
      return directory.current;
    } finally {
      if(!ctrl.signal.aborted)setLoading(false);
    }
  }, []);
  useEffect(()=>{
    mounted.current=true;void load();
    return ()=>{mounted.current=false;listRequest.current?.abort();configRequest.current?.abort();};
  },[load]);

  const rows = useMemo<Row[]>(() => {
    const out: Row[] = [];
    for (const p of plugins) {
      out.push({
        key: `plugin:${p.name}`, kind: "plugin", name: p.name,
        displayName: p.displayName || p.name,
        description: p.descriptionZh || p.description || "",
        enabled: !!p.enabled,
        source: p.marketplaceName || "local",
        iconUrl: p.logo || "",
        path: p.path,
      });
    }
    for (const s of skills) {
      out.push({
        key: `skill:${s.id}`, kind: "skill", name: s.name, dbId: s.id,
        displayName: s.display_name || s.name,
        description: s.description || "",
        enabled: s.is_active&&s.auto_load!==false,
        source: s.source || "custom",
        iconUrl: marketIconOf(s.meta),
      });
    }
    for (const m of connectors) {
      out.push({
        key: `connector:${m.id}`, kind: "connector", name: m.name, dbId: m.id,
        displayName: m.display_name || m.name,
        description: m.description || m.transport || "",
        enabled: m.is_active,
        source: m.source || "custom",
        iconUrl: marketIconOf(m.meta),
      });
    }
    // plan-693-2868（P4b）：微应用行。`enabled: true` 只是「已安装」的占位——
    // 微应用没有启停语义（装上即可注入），行内不渲染 Switch（见下方渲染处）。
    for (const m of microApps) {
      out.push({
        key: `microapp:${m.appId}`, kind: "microapp", name: m.appId,
        displayName: m.name || m.appId,
        description: m.description || "",
        enabled: true,
        // `.origin.json` 缺失时后端已回落 local，这里再兜一次
        source: m.origin?.source || "local",
        path: m.path || undefined,
      });
    }
    // 外置微应用也归到「微应用」类，**与内置行完全一致**：同一套来源标签、同一种说明口径、
    // 同样不渲染 Switch（见下方渲染处）。用户视角它就是一个装在本机的微应用，
    // 「自带进程 / 仅前端」「外置」这些实现细节不该出现在已安装列表里。
    // `external` 只留一个用途：它的目录属于用户自己（常在仓库里），行内不给「移除」。
    for (const x of extItems) {
      out.push({
        key: `microext:${x.id}`, kind: "microapp", name: x.id,
        displayName: x.name || x.id,
        // 说明口径与内置行一致：用 microapp.json 自己的 description（为空则由渲染处兜「暂无说明」）。
        // 版本号已经在名称行旁的来源标签里体现，不再占用说明栏；声明问题保持最高优先级。
        description: x.problems.length ? `声明问题：${x.problems.join("；")}` : (x.description || ""),
        enabled: true,
        source: "local",
        path: x.dir,
        external: true,
        running: x.state === "running",
      });
    }
    return out;
  }, [plugins, skills, connectors, microApps, extItems]);

  /** 来源选项（从已加载行聚合，保证下拉里不会出现空选项） */
  const sourceOptions = useMemo(() => {
    const set = new Set<string>();
    for (const r of rows) set.add(SOURCE_LABEL[r.source] || r.source || "其他");
    if(dshCount)set.add(DSH_SOURCE);
    return [...set].sort((a, b) => a.localeCompare(b, "zh-Hans-CN"));
  }, [rows,dshCount]);

  const filtered = useMemo(() => {
    let list = rows;
    if (kindFilter !== "all") list = list.filter((r) => r.kind === kindFilter);
    // plan-41-226：来源筛选（补充用户指出的「没有插件的筛选项」）
    if (sourceFilter) list = list.filter((r) => (SOURCE_LABEL[r.source] || r.source || "其他") === sourceFilter);
    const q = query.trim().toLowerCase();
    if (q) {
      list = list.filter((r) =>
        `${r.displayName} ${r.name} ${r.description}`.toLowerCase().includes(q));
    }
    return list;
  }, [rows, kindFilter, sourceFilter, query]);

  /** 按来源分组（同组内保持 插件 → 技能 → 连接器 → 微应用 的稳定顺序） */
  const grouped = useMemo(() => {
    const order: InstKind[] = ["plugin", "skill", "connector", "microapp"];
    const map = new Map<string, Row[]>();
    for (const r of [...filtered].sort((a, b) => order.indexOf(a.kind) - order.indexOf(b.kind))) {
      const label = SOURCE_LABEL[r.source] || r.source || "其他";
      const arr = map.get(label) ?? [];
      arr.push(r);
      map.set(label, arr);
    }
    return [...map.entries()];
  }, [filtered]);

  // 详情只保存选中项身份和按需读取的路径。两个界面都展示重读后的最新启用状态。
  const selected=detail&&rows.find(row=>row.key===detail.key&&row.name===detail.name);
  const inspector=selected&&detail?{...selected,path:selected.path||detail.path}:null;
  useEffect(()=>{
    if(!loading&&detail&&!selected)setDetail(null);
  },[loading,detail,selected]);

  const beginWrite=(row:Row)=>{
    if(writing.current||loading||!mounted.current)return false;
    const matches=rows.filter(x=>x.key===row.key);
    if(matches.length!==1||matches[0]!.name!==row.name||matches[0]!.source!==row.source
      ||matches[0]!.enabled!==row.enabled||matches[0]!.path&&matches[0]!.path!==row.path){
      toast.error("条目已变化或存在同名项，请刷新并核对后再操作。");
      return false;
    }
    writing.current=true;
    setBusy(row.key);
    return true;
  };
  const endWrite=()=>{writing.current=false;if(mounted.current)setBusy(null);};
  const toggleEnabled=async(row:Row)=>{
    if(row.kind==="microapp"||!beginWrite(row))return;
    try{
      const enabled=!row.enabled;
      let confirmed=false;
      if(row.kind==="plugin"){
        const result=await api.pluginSetEnabled(row.name,enabled);
        confirmed=result?.ok===true&&result.name===row.name&&result.enabled===enabled;
      }else if(row.dbId!=null){
        // 仅开启时补 auto_load=true；关闭时保留原来的自动加载偏好。
        if(row.kind==="skill"){
          const saved=await api.updateSkill(row.dbId,enabled?{is_active:true,auto_load:true}:{is_active:false});
          confirmed=saved?.id===row.dbId&&saved.name===row.name&&saved.is_active===enabled&&(!enabled||saved.auto_load===true);
        }else{
          const saved=await api.updateMcpServer(row.dbId,{is_active:enabled});
          confirmed=saved?.id===row.dbId&&saved.name===row.name&&saved.is_active===enabled;
        }
      }
      const next=await load(row.kind);
      if(!mounted.current)return;
      if(!confirmed||!next||!matchesToggle(next,row,enabled)){
        toast.error("无法确认启停结果，请刷新目录核对当前状态。");
      }
    }catch{
      // 失败也可能发生在服务已落盘、应答中断之后，只重读，不自动重发。
      await load();
      if(mounted.current)toast.error("未能确认启停操作，请核对最新列表。");
    }finally{endWrite();}
  };
  const requestToggle=(row:Row)=>{
    if(!row.enabled&&(row.kind==="plugin"||row.kind==="connector"))setActivation(row);
    else void toggleEnabled(row);
  };

  /** 停止一个正在运行的外置微应用进程（plan-external-microapps）。
   *
   *  为什么放在操作区图标里而不是行内开关：用户明确要求外置行与内置行长得一样、不要启停开关；
   *  而进程一旦被拉起就必须有地方结束它，否则只能退出整个应用。图标只在 state === "running"
   *  时渲染（未运行不出现），停止后立即重读清单，让界面反映真实状态。 */
  const stopExternal = async (row: Row) => {
    if (!row.external||!row.running||!beginWrite(row)) return;
    try {
      const ok = await useMicroappsExtStore.getState().stop(row.name);
      // 无论成败都重读一次：进程可能已经自行退出，界面不能停在旧状态
      await useMicroappsExtStore.getState().load(true);
      if (ok) toast.success(`已停止「${row.displayName}」的进程`);
      else toast.error(`停止「${row.displayName}」失败，请稍后重试`);
    } finally { endWrite(); }
  };

  const doRemove = async () => {
    const t=dropTarget;
    setDropTarget(null);
    // 外置进程目录不属于应用；内置项也不应通过列表删除。
    if(!t||t.external||t.source==="builtin"||!beginWrite(t))return;
    const release=t.kind==="microapp"?beginMicroWrite("remove",t.name):undefined;
    if(t.kind==="microapp"&&!release){
      endWrite();
      toast.error("微应用库正在更新，请稍后核对再移除。");
      return;
    }
    try{
      let confirmed=false;
      if(t.kind==="plugin"){
        const result=await api.pluginUninstall(t.name);
        confirmed=result?.ok===true&&result.name===t.name;
      }else if(t.kind==="skill"&&t.dbId!=null)confirmed=(await api.deleteSkill(t.dbId))?.ok===true;
      else if(t.kind==="connector"&&t.dbId!=null)confirmed=(await api.deleteMcpServer(t.dbId))?.ok===true;
      else if(t.kind==="microapp"){
        const result=await api.removeMicroApp(t.name,"all");
        confirmed=result?.ok===true&&result.appId===t.name&&result.version==="all"&&result.appRemoved===true;
        // 离开设置页时也要更新正在使用的命令菜单，不能等到过期才发现该项已不存在。
        if(!mounted.current){await reloadMicroApps(true);return;}
        // 下方 load("microapp") 同时复核目录和菜单，不对同一次删除重复扫库。
      }
      const next=await load(t.kind);
      if(mounted.current&&(!confirmed||!next||!absent(next,t))){
        toast.error("无法确认移除结果，请刷新目录核对。");
      }
    }catch{
      await load();
      if(mounted.current)toast.error("未能确认移除操作，请核对最新列表。");
    }finally{release?.();endWrite();}
  };

  /** 前往市场：左面板「拓展」入口（nav=skills），由 App 的离开设置通道处理 */
  const gotoMarket = () => {
    window.dispatchEvent(new CustomEvent("chatcoder:leave-settings", { detail: { nav: "skills" } }));
  };

  /** 扫描本机技能目录（plan-41-225：从导入弹窗里提为一级入口——
   *  "想扫描"不该先开"导入"弹窗） */
  const scanSkills = async () => {
    try {
      const res = await api.scanSkills();
      await load();
      notify(`已扫描本机技能目录（新增 ${res.added ?? 0} 个）`);
    } catch (e) { notify("扫描失败：" + String(e)); }
  };

  /** 扫描本机已配置的 MCP 服务器并导入（默认不启用，由用户逐个开启）
   *
   *  plan-537-2262 S3：先查重再创建、逐条结算——此前不查重，重复扫描会把同一批配置反复建库；
   *  中途一条失败还会直接抛到外层 catch，已创建的条目留在库里但用户只看到「扫描失败」。 */
  const scanMcp = async () => {
    try {
      const candidates = await api.scanMcpServers();
      if (candidates.length === 0) { notify("本机未发现可导入的 MCP 配置"); return; }
      const existing = await api.listMcpServers();
      // 判重主键：名称（忽略大小写）；兜底指纹：启动命令 + 参数，命中同名不同源的重复配置
      const nameKeys = new Set(existing.map((m) => m.name.trim().toLowerCase()));
      const fingerprintOf = (command?: string | null, args?: string[] | null) => {
        const cmd = (command || "").trim();
        return cmd ? `${cmd} ${(args ?? []).join(" ")}`.trim().toLowerCase() : "";
      };
      const fingerprints = new Set(
        existing.map((m) => fingerprintOf(m.command, m.args)).filter((fp) => fp !== ""),
      );
      let created = 0;
      let skipped = 0;
      let failed = 0;
      let firstError = "";
      for (const c of candidates) {
        const nameKey = c.name.trim().toLowerCase();
        const fingerprint = fingerprintOf(c.command, c.args);
        if (nameKeys.has(nameKey) || (fingerprint !== "" && fingerprints.has(fingerprint))) {
          skipped += 1;
          continue;
        }
        try {
          await api.createMcpServer({
            name: c.name, transport: c.transport, command: c.command || undefined,
            args: c.args, env: c.env || undefined, url: c.url || undefined,
            is_active: false, path: c.source_path || undefined,
          });
          created += 1;
          // 同一批候选里可能有重复项，创建成功后同步进集合，后续同项直接跳过
          nameKeys.add(nameKey);
          if (fingerprint !== "") fingerprints.add(fingerprint);
        } catch (e) {
          failed += 1;
          if (!firstError) firstError = reasonText(e);
        }
      }
      await load();
      let msg = `已导入 ${created} 个连接器（默认未启用）；跳过 ${skipped} 个已存在`;
      if (failed > 0) msg += `；失败 ${failed} 个：${firstError}`;
      notify(msg);
    } catch (e) { notify("扫描失败：" + reasonText(e)); }
  };

  // ── 技能仓库：打开弹窗时加载列表（与 SkillsPanel 同一套 API，能力对等） ──
  const repoSequence=useRef(0);
  const [repoLoading,setRepoLoading]=useState(false),[repoError,setRepoError]=useState(false);
  const loadRepos = useCallback(async () => {
    const request=++repoSequence.current;
    setRepoLoading(true);setRepoError(false);
    try {
      const next=await api.listSkillRepos();
      if(request===repoSequence.current)setRepos(next);
    } catch { if(request===repoSequence.current)setRepoError(true); }
    finally { if(request===repoSequence.current)setRepoLoading(false); }
  }, []);
  useEffect(() => {
    if(repoOpen)void loadRepos();
    return ()=>{repoSequence.current++;};
  }, [repoOpen,loadRepos]);

  /** 计数标签：固定渲染五类（全部 / 插件 / 技能 / 连接器 / 微应用），**不按数据量过滤**。
   *
   *  plan-41-226 修正：此前按「无数据不渲染」过滤，本机插件数为 0 时「插件」标签整个消失，
   *  用户反馈「没有插件选项」。标签是**导航**（告诉用户有哪些类型可看），不是结果列表；
   *  数量为 0 本身就是有效信息（“我还没装插件”），标签消失反而让人以为该类型不被支持。
   *  点击空类型时给明确空态与前往市场引导，因此不存在“点了没反应”的问题。 */
  /** dsh 第三方插件只在「全部 / 插件」筛选下展示：它属于插件，但与市场插件不同源 */
  const showCordis = kindFilter === "all" || kindFilter === "plugin";
  const includeDesktop=showCordis&&(!sourceFilter||sourceFilter===DSH_SOURCE);
  // 与插件宿主共用当前目录快照，不额外触发服务探测、工具刷新或启用。
  const rechecking=useRef(false);
  const bridge=useMemo(()=>dshCount
    ?reservedConnector(connectors,loadError.some(v=>v.startsWith("连接器（")))
    :undefined,[dshCount,connectors,loadError]);
  const connector=():DeskConnector|undefined=>{
    if(!bridge||pluginHost.desk.stage!=="ready")return;
    const {id,...labels}=bridge;
    const disabled=loading||!!busy||pluginHost.desk.busy;
    return {
      ...labels,disabled,
      title:loading?"正在核对工具连接器…":labels.title,
      note:loading?"":labels.note,
      action:id?"查看工具连接器":"重新核对",
      run(){
        if(disabled||rechecking.current||writing.current||!mounted.current)return;
        if(!id){
          rechecking.current=true;
          void load("connector").finally(()=>{rechecking.current=false;});
          return;
        }
        // 复用现有详情，关闭时保留原搜索词、来源和页码。后续启用仍需单独确认。
        const row=rows.find(r=>r.kind==="connector"&&r.dbId===id&&r.name==="dsh-plugins"&&r.source==="plugin");
        if(row)setDetail(row);
      },
    };
  };
  const desktop={...pluginHost,desk:{...pluginHost.desk,connector:connector()}};
  const {matches,stage}=desktop.desk;
  const visibleDesktop=includeDesktop?(matches.length||Number(stage==="loading"||stage==="error")):0;

  const filterTabs: Array<{ key: "all" | InstKind; label: string; n: number }> = [
    { key: "all", label: "全部", n: counts.plugin + counts.skill + counts.connector + counts.microapp + dshCount },
    { key: "plugin", label: "插件", n: counts.plugin + dshCount },
    { key: "skill", label: "技能", n: counts.skill },
    { key: "connector", label: "连接器", n: counts.connector },
    // plan-693-2868（D1 / P4b）：第四类。计数 = 库里装了几个 appId（不是版本数）
    { key: "microapp", label: "微应用", n: counts.microapp },
  ];
  return {
    openConfig, loading, loadError, query, setQuery, kindFilter, setKindFilter, sourceFilter, setSourceFilter,
    busy, dropTarget, setDropTarget, detail:inspector, setDetail, dialog, setDialog, configServer, setConfigServer, dshCount,
    activation,setActivation,requestToggle,
    desktop, includeDesktop, visibleDesktop, repoOpen, setRepoOpen, repos, repoUrl, setRepoUrl, repoBusy, setRepoBusy, repoSkills,
    setRepoSkills, load, rows, sourceOptions, filtered, grouped, toggleEnabled, stopExternal, doRemove, gotoMarket,
    scanSkills, scanMcp, loadRepos, repoLoading, repoError, showCordis, filterTabs,
  } as const;
}

function linksMatch(catalog:Directory,name:string,enabled?:boolean){
  return verifyLinks(catalog.skill,name,enabled)&&verifyLinks(catalog.connector,name,enabled);
}

function matchesToggle(catalog:Directory,row:Row,enabled:boolean){
  if(row.kind==="plugin"){
    const found=catalog.plugin.filter(p=>p.name===row.name);
    return found.length===1&&found[0]!.enabled===enabled&&linksMatch(catalog,row.name,enabled);
  }
  if(row.kind==="microapp")return false;
  const item=catalog[row.kind].find(x=>x.id===row.dbId&&x.name===row.name);
  return item?.is_active===enabled&&(row.kind!=="skill"||!enabled||item.auto_load===true);
}

function absent(catalog:Directory,row:Row){
  if(row.kind==="plugin")return !catalog.plugin.some(p=>p.name===row.name)&&linksMatch(catalog,row.name);
  if(row.kind==="microapp")return !catalog.microapp.some(m=>m.appId===row.name);
  return !catalog[row.kind].some(x=>x.id===row.dbId);
}

export { useInstalledPanelInventory };
