import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type MarketCategoryFacet, type MarketItem, type MarketKind } from "../../api/client";
import { notify as toast } from "../../store/toast";
import { beginMicroWrite,installedVersion,reloadMicroApps,useMicroAppsStore } from "../../store/microapps";
import { installMarketEntry,matchesRegistration,removeMarketEntry,sameMarketRecord,setMarketEntry } from "./marketWrites";
import { useNavIntentStore } from "../../store/navIntent";
import { Badge, Menu, Switch } from "../ui";
import { IconPlus, IconTrash, IconMoreHorizontal, IconCheck, IconSpinner } from "../icons";
import {
    KINDS, MarketIcon, PAGE_SIZE, SEARCH_DEBOUNCE_MS, aggregateCategories, fuzzyHit, installNotice, notify,
    type MarketTab,
  } from "./MarketPanel.shared";

function useMarketPanelCatalog() {
  // plan-20261009-ui A：输入框「+」浮窗的「探索更多…」带着分类意图而来，挂载时消费一次并预选对应标签
  const [kind, setKind] = useState<MarketTab>(() => useNavIntentStore.getState().takeMarketKind() ?? "plugin");
  const [items, setItems] = useState<MarketItem[]>([]);
  const [categories, setCategories] = useState<MarketCategoryFacet[]>([]);
  const [marketUrl, setMarketUrl] = useState("");
  const [loading, setLoading] = useState(false);
  /** plan-20261009-ui U9：每个类型最近一次（无筛选）的总数，分段标签上展示计数 */
  const [totals, setTotals] = useState<Partial<Record<MarketTab, number>>>({});
  /** plan-693-2868（P4）：微应用标签的重载信号——顶部刷新按钮也作用于它（子组件自己取数） */
  const [microReload, setMicroReload] = useState(0);
  const operation=useMicroAppsStore(s=>s.operation);
  const uploading=operation?.kind==="import",packagePending=!!operation;
  /** 刚装好的条目 id：安装按钮先「形变」成已安装的对勾停留片刻，再换成启停 / 更多操作 */
  const [recent, setRecent] = useState<string | null>(null);
  const recentTimer = useRef(0);
  /** plan-41-225：远端分页状态——全量可见靠它（本地只持有已加载的页） */
  const [page, setPage] = useState(1);
  const [lastPage, setLastPage] = useState(1);
  const [total, setTotal] = useState(0);
  const [loadingMore, setLoadingMore] = useState(false);
  const [degraded, setDegraded] = useState(false);
  /** 图标加载失败的条目 id（回退首字母色块，避免破图） */
  const [iconFailed, setIconFailed] = useState<Set<string>>(new Set());
  const scrollRef = useRef<HTMLDivElement>(null);
  /** plan-693-2868（P4）：导入微应用包用的隐藏 file input（见 importMicroAppPackage 注释） */
  const importInputRef = useRef<HTMLInputElement>(null);
  /** 分类胶囊行：右侧还有内容时渐隐提示可横向滑动 */
  const catsRef = useRef<HTMLDivElement|null>(null);
  const [catsOverflow, setCatsOverflow] = useState(false);
  const [catsBefore, setCatsBefore] = useState(false);
  const latestPage = useRef(0);
  const reading=useRef<{request:number;pageNum:number;append:boolean}>();
  const advancing = useRef<number|null>(null);
  const [moreFailed,setMoreFailed]=useState(false);
  const [pageError, setPageError] = useState(false);
  const [query, setQuery] = useState("");
  /** 已选分类 code（"" = 全部；"__featured__" = 精选，本地过滤） */
  const [category, setCategory] = useState("");
  const [sort, setSort] = useState<"hot" | "new">("hot");
  const [detail, setDetail] = useState<MarketItem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [activation,setActivation] = useState<MarketItem|null>(null);
  const writing=useRef(false);
  const mounted=useRef(false);
  useEffect(()=>{mounted.current=true;return ()=>{
    mounted.current=false;latestPage.current++;window.clearTimeout(recentTimer.current);
  };},[]);
  /** plan-284-1451：刷新按钮的旋转态（点击后至少转满一圈，给足视觉反馈） */
  const [refreshing, setRefreshing] = useState(false);
  const [dropTarget, setDropTarget] = useState<MarketItem | null>(null);
  /** 主动作对话框：插件安装 / 技能导入 / 连接器添加 */
  const [dialog, setDialog] = useState<null | "plugin" | "skill" | "connector">(null);
  /** 查询参数快照（避免异步回写时读到已变的 state） */
  const queryRef = useRef({ kind, query: "", category: "", sort: "hot" });
  /** 已加载条目镜像：加载更多时需基于「最新列表」追加，并用于分类兑底聚合 */
  const itemsRef = useRef<MarketItem[]>([]);
  useEffect(() => { itemsRef.current = items; }, [items]);
  useEffect(() => () => window.clearTimeout(recentTimer.current), []);
  useEffect(() => {
    const el = catsRef.current;
    if (!el) return;
    const check = () => {
      setCatsBefore(el.scrollLeft > 2);
      setCatsOverflow(el.scrollLeft + el.clientWidth < el.scrollWidth - 2);
    };
    // plan-20261213-pages：分类条只在还能前进时接管纵向滚轮，首尾交回页面，不吞触控板横滑。
    const wheel = (e: WheelEvent) => {
      if (e.ctrlKey || e.shiftKey || Math.abs(e.deltaX) >= Math.abs(e.deltaY)) return;
      const before = el.scrollLeft;
      el.scrollLeft += e.deltaY * (e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? el.clientWidth : 1);
      if (el.scrollLeft !== before) e.preventDefault();
    };
    check();
    const ro = new ResizeObserver(check);
    ro.observe(el);
    el.addEventListener("scroll", check, { passive: true });
    el.addEventListener("wheel", wheel, { passive: false });
    return () => {
      ro.disconnect();
      el.removeEventListener("scroll", check);
      el.removeEventListener("wheel", wheel);
    };
  }, [categories, kind]);

  /** plan-41-225：拉取市场数据（远端分页 + 归一化 + 已装状态；失败自动降级到缓存/本机）。
   *  append=false 用于切类型/搜索/分类/排序（重置到第 1 页）；
   *  append=true 用于滚到底部的加载更多（追加而非替换，保证滚动位置不跳）。 */
  const fetchPage = useCallback(async (k: MarketKind, pageNum: number, append: boolean) => {
    if (queryRef.current.kind !== k) return;
    if(append&&advancing.current!=null)return;
    const request = ++latestPage.current;
    reading.current={request,pageNum,append};
    advancing.current=append?request:null;
    setMoreFailed(false);
    const snap = { ...queryRef.current, kind: k };
    setPageError(false);
    if (append) setLoadingMore(true); else setLoading(true);
    try {
      const res = await api.marketBrowse({
        kind: snap.kind,
        page: pageNum,
        pageSize: PAGE_SIZE,
        keyword: snap.query,
        // 本地伪分类（精选）不传远端；其余 code 透传以覆盖全库筛选
        category: snap.category.startsWith("__") ? "" : snap.category,
        sort: snap.sort as "hot" | "new",
      });
      // 丢弃过期响应（筛选快速切换 / 切类型期间的回包）
      const cur = queryRef.current;
      if (request !== latestPage.current || cur.kind !== snap.kind || cur.query !== snap.query
        || cur.category !== snap.category || cur.sort !== snap.sort) return;
      // 新上架 / 排序变化可能使相邻页有重合项。每个实体只出现一张卡，并保留首次出现的位置。
      const merged=append?[...itemsRef.current,...(res.items??[])]:res.items??[];
      const nextItems=Array.from(new Map(merged.map(it=>[it.id,it])).values());
      itemsRef.current=nextItems;
      setItems(nextItems);
      setDetail(old=>old&&old.kind===snap.kind?(nextItems.find(n=>n.id===old.id)??old):old);
      setPage(res.page ?? pageNum);
      setLastPage(res.lastPage ?? 1);
      setTotal(res.total ?? 0);
      if (!snap.query && !snap.category) setTotals((prev) => ({ ...prev, [snap.kind]: res.total ?? 0 }));
      // 分类：优先用远端 facets；为空时从已加载条目聚合，保证筛选条不空着。
      // 均无数据时保留上一次的分类，避免排序/翻页瞬间分类条闪成空白（伴生页面抖动）。
      const nextCats = (res.categories ?? []).length > 0
        ? (res.categories ?? [])
        : aggregateCategories(nextItems);
      if (nextCats.length > 0) setCategories(nextCats);
      setMarketUrl(res.marketUrl || "");
      setDegraded(!!res.degraded);
    } catch (e) {
      if (request !== latestPage.current) return;
      setMoreFailed(append);
      setPageError(true);
      notify("加载市场失败：" + String(e));
    } finally {
      if(reading.current?.request===request)reading.current=undefined;
      if(advancing.current===request)advancing.current=null;
      if (request === latestPage.current) { setLoadingMore(false); setLoading(false); }
    }
  }, []);

  /** 查询条件变化 → 重置到第 1 页重新拉取。
   *  搜索词防抖 400ms 并走**远端**（全库检索）：43,710 条不可能在本地过滤。
   *  plan-693-2868（P4）：第四标签「微应用」不走市场接口（D11），由 MicroAppsPanel 自己取数，
   *  这里直接跳过——否则会拿微应用当市场类型打一次必然失败的 /market/browse。 */
  useEffect(() => {
    latestPage.current++;
    advancing.current=null;
    setMoreFailed(false);
    setLoadingMore(false);
    setPageError(false);
    setLoading(kind !== "microapp");
    queryRef.current = { kind, query: query.trim(), category, sort };
    if (kind === "microapp") return;
    const delay = query.trim() ? SEARCH_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => { void fetchPage(kind, 1, false); }, delay);
    return () => window.clearTimeout(timer);
  }, [kind, query, category, sort, fetchPage]);

  /** 切换类型：分类回退「全部」（分类集合随类型变化），保留搜索词（跨类型检索意图延续） */
  const switchKind = (k: MarketTab) => {
    if (k === kind) return;
    setCategory("");
    if (catsRef.current) catsRef.current.scrollLeft = 0;
    setDetail(null);setActivation(null);setDropTarget(null);setRecent(null);
    itemsRef.current=[];setItems([]);
    setCategories([]);setTotal(0);setLastPage(1);setDegraded(false);setMarketUrl("");
    setPage(1);
    setKind(k);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  /** 无限滚动：距底 400px 且还有下一页时追加加载（微应用标签不分页） */
  const onScroll = () => {
    if (kind === "microapp") return;
    const el = scrollRef.current;
    if (!el || loading || loadingMore || pageError) return;
    if (page >= lastPage) return;
    if (el.scrollHeight - el.scrollTop - el.clientHeight < 400) {
      void fetchPage(kind, page + 1, true);
    }
  };

  /** 图标加载失败记录（回退首字母色块，避免破图） */
  const onIconFail = useCallback((id: string) => {
    setIconFailed((prev) => {
      const next = new Set(prev);
      next.add(id);
      return next;
    });
  }, []);

  /** 本地可见集：远端已完成分类/关键词检索，这里再叠三件事——
   *  1）「精选」本地开关；
   *  2）模糊匹配收窄（少打字、跳字母也能命中，见 fuzzyHit）；
   *  3）已安装条目置顶（装过的排在上面，方便直接启停 / 卸载）。 */
  const visible = useMemo(() => {
    let list = items;
    if (category === "__featured__") list = list.filter((i) => i.featured || i.installed);
    const q = query.trim();
    if (q) {
      const hits = list.filter((i) =>
        fuzzyHit(`${i.displayName} ${i.name} ${i.description ?? ""} ${(i.tags ?? []).join(" ")}`, q));
      // 模糊收窄只在确实有命中时生效：远端可能是语义匹配，本地过滤不该把结果清空
      if (hits.length > 0) list = hits;
    }
    // 稳定排序：已安装在前，其余保持远端给出的顺序
    return [...list].sort((a, b) => Number(b.installed ?? false) - Number(a.installed ?? false));
  }, [items, category, query]);

  /** 分组展示：**仅连接器页**分「内置 / 本机已安装 / 市场精选」三段。
   *  连接器天然有"系统内置（数据库连接 / 开发调试）"这一类，分组能让用户看懂
   *  "哪些是自带的、哪些是我装的"；技能与插件页则不需要分段——
   *  它们的已安装条目已被"置顶"排序表达（用户明确要求：技能与插件不分列）。 */
  const sections = useMemo(() => {
    if (kind !== "connector") {
      return [{ key: "all" as const, label: "", items: visible }];
    }
    const buckets = [
      { key: "builtin" as const, label: "内置", items: [] as MarketItem[] },
      { key: "local" as const, label: "本机已安装", items: [] as MarketItem[] },
      { key: "market" as const, label: "市场精选", items: [] as MarketItem[] },
    ];
    for (const it of visible) {
      const idx = it.group === "builtin" ? 0 : it.group === "local" ? 1 : 2;
      buckets[idx].items.push(it);
    }
    return buckets.filter((b) => b.items.length > 0);
  }, [visible, kind]);

  /** 组标题只在连接器页出现（且不带计数——数量由标题行的规模徽标承担） */
  const showGroupTitles = kind === "connector";

  /** 市场三类的 kind（微应用标签下为 null）：所有 /market/* 调用都只在这里非空时发起。 */
  const marketKind: MarketKind | null = kind === "microapp" ? null : kind;
  const heroCount = kind === "microapp" ? 0 : total;

  function beginWrite(item:MarketItem){
    if(writing.current||!mounted.current)return false;
    const current=itemsRef.current.find(x=>x.id===item.id);
    if(item.localConflict||!current||!sameMarketRecord(current,item)||item.kind!==queryRef.current.kind){
      toast.error("条目已变化，请刷新后重新选择。");
      setDetail(null);
      return false;
    }
    writing.current=true;
    setBusy(item.id);
    return true;
  }
  function finished(){
    writing.current=false;
    if(mounted.current)setBusy(null);
  }
  function patchCurrent(item:MarketItem,changes:Partial<MarketItem>|null,alias?:(row:MarketItem)=>boolean){
    if(!mounted.current||item.kind!==queryRef.current.kind)return;
    // 仅更新原用户操作指向的行，离开的分类不接收旧写入结果。
    const next=(row:MarketItem)=>row.kind===item.kind&&(row.id===item.id?sameMarketRecord(row,item):alias?.(row));
    const values=itemsRef.current;
    if(!values.some(next))return;
    const merged=changes?values.map(it=>next(it)?{...it,...changes}:it):values.filter(it=>!next(it));
    itemsRef.current=merged;
    setItems(merged);
    setDetail(prev=>prev&&next(prev)?(changes?{...prev,...changes}:null):prev);
  }
  const refreshCurrent=async(item:MarketItem)=>{
    if(mounted.current&&item.kind===queryRef.current.kind)await fetchPage(item.kind,1,false);
  };
  const uncertain=async(item:MarketItem)=>{
    if(!mounted.current)return;
    toast.error("未能确认这次变更。请到「已安装」核对，避免重复提交。");
    setDetail(prev=>prev?.id===item.id?null:prev);
    await refreshCurrent(item);
  };
  const installItem = async (item: MarketItem) => {
    if(!beginWrite(item))return;
    try{
      const {reply,record}=await installMarketEntry(item);
      if(!mounted.current)return;
      patchCurrent(item,record);
      if(item.kind==="plugin"){
        toast.success(installNotice({name:item.displayName||reply.name,skills:reply.skills,
          connectors:reply.connectorCount,enabled:record.enabled}));
      }else{
        const kind=item.kind==="skill"?"技能":"连接器";
        toast.success(`已添加${kind}「${item.displayName||reply.name}」${record.enabled?"，当前已启用。":"，可在「已安装」中启用。"}`);
      }
      if(queryRef.current.kind===item.kind){
        setRecent(item.id);
        window.clearTimeout(recentTimer.current);
        recentTimer.current=window.setTimeout(()=>setRecent(null),1600);
      }
      await refreshCurrent(item);
    }catch{await uncertain(item);}
    finally{finished();}
  };

  /** 前往「设置 → 扩展管理」管理已安装项（市场页只负责发现与获取） */
  const goManage = () => {
    setDetail(null);
    window.dispatchEvent(new CustomEvent("chatcoder:open-settings", { detail: { tab: "extensions" } }));
  };

  const confirmToggle=async(item:MarketItem)=>{
    if(!beginWrite(item))return;
    try{
      const {enabled,reg}=await setMarketEntry(item);
      patchCurrent(item,{enabled},row=>reg?matchesRegistration(row,reg):item.localId!=null&&row.localId===item.localId);
      const partial=reading.current;
      if(mounted.current&&partial?.request===latestPage.current&&item.kind===queryRef.current.kind){
        advancing.current=null;
        await fetchPage(item.kind,partial.pageNum,partial.append);
      }
    }catch{await uncertain(item);}
    finally{finished();}
  };
  const toggleEnabled=(item:MarketItem)=>{
    if(item.localConflict){goManage();return;}
    if(!item.enabled&&(item.kind==="plugin"||item.kind==="connector"))setActivation(item);
    else void confirmToggle(item);
  };
  const doUninstall=async()=>{
    const t=dropTarget;
    setDropTarget(null);
    if(!t||!beginWrite(t))return;
    try{
      await removeMarketEntry(t);
      if(!mounted.current)return;
      // 本地前置条目不属于远端市场，卸载后不能退化成不存在的下载链接。
      const local=t.id.startsWith(t.kind+":local:")||t.group==="local";
      setDetail(prev=>prev?.id===t.id?null:prev);
      setRecent(prev=>prev===t.id?null:prev);
      patchCurrent(t,local?null:{installed:false,enabled:false,installKind:"remote",localId:undefined});
      await refreshCurrent(t);
    }catch{await uncertain(t);}
    finally{finished();}
  };

  /** plan-693-2868（P4）：导入本地 .ccapp / .zip 包进微应用库（`POST /api/microapps/import`）。
   *
   *  与市场三类的「安装 / 导入」弹窗分开：微应用没有市场条目、没有远端 ident，
   *  输入就是一个本地文件。走隐藏的 `input[type=file]` 而不是主进程选路径：
   *  `api.importMicroApp` 要的是 `File`（multipart 上传），主进程的选路径 IPC 只回字符串；
   *  这条通道在网页调试下同样可用，不必区分桌面/网页。
   *  导入后**默认不启用**（后端返回 enabled=false），成功提示照后端 message 说清下一步。 */
  const importMicroAppPackage = () => {
    const input = importInputRef.current;
    if (!input||useMicroAppsStore.getState().operation||queryRef.current.kind!=="microapp") return;
    input.value = ""; // 允许连续导入同一个文件（否则 change 不触发）
    input.click();
  };

  /** 文件对话框回来时检查页面和单次提交；复核目录后仅更新本地库，不主动重拉社区。 */
  const onImportFilePicked = async (file: File | undefined) => {
    if(!file||!mounted.current||queryRef.current.kind!=="microapp")return;
    const release=beginMicroWrite("import","file");
    if(!release)return;
    try{
      const saved=await api.importMicroApp(file);
      const records=await reloadMicroApps(true);
      if(saved?.ok!==true||saved.enabled!==false||!installedVersion(records,saved.appId,saved.version)){
        toast.error("未能确认导入结果，请先在「已安装」核对版本。");
        return;
      }
      toast.success(saved.message||`已导入 ${saved.appId}@${saved.version}，默认未启用。`);
    }catch{
      toast.error("导入未完成，请核对文件格式、版本和「已安装」列表。");
    }finally{
      release();
    }
  };

  /** 刷新：重拉当前查询并让图标转满一圈（点击的即时反馈）。
   *  plan-693-2868（P4）：微应用标签自己取数（MicroAppsPanel），这里只递一个重载信号。 */
  const refresh = async () => {
    if (refreshing) return;
    setRefreshing(true);
    try {
      if (kind === "microapp") setMicroReload((n) => n + 1);
      else await fetchPage(kind, 1, false);
    } finally {
      // 至少转满一圈（--dur-spin 基准 0.8s）再停下，避免"点了没转完就复位"
      window.setTimeout(() => setRefreshing(false), 820);
    }
  };

  /** 当前标签元数据。plan-693-2868 §7 P4-5：原写法 `KINDS.find(...)!` 是**非空断言**——
   *  `kind` 一旦出现表里没有的值（新增标签、navIntent 带进未知值）就整页白屏；
   *  改为兜底到第一项，漏项最多是「标签名不对」，不会把界面打挂。 */
  const current = KINDS.find((k) => k.key === kind) ?? KINDS[0];

  /** 卡片渲染（plan-20261009-ui U9；分组列表复用）：
   *  图标块 + 名称 + 两行说明；底部左为分类 / 精选徽标，右为操作区。
   *  未安装：「安装」按钮——点击后依次形变为「安装中（转圈）→ 已安装（对勾）」，对勾停留片刻再换成启停 + 更多；
   *  已安装：「…」菜单（详情 / 卸载）+ 启停滑块。 */
  const renderCard = (item: MarketItem, index: number) => {
    const installing = busy === item.id && !item.installed;
    const justDone = recent === item.id;
    const showInstall = !item.installed || justDone;
    const stage = justDone ? "done" : installing ? "busy" : "idle";
    return (
      <div
        key={item.id}
        className={"mkt-card" + (item.installed ? " is-installed" : "")}
        style={{ ["--i" as string]: Math.min(index, 11) }}
        role="button"
        tabIndex={0}
        onClick={() => setDetail(item)}
        onKeyDown={(e) => {
          if (e.target !== e.currentTarget) return;
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setDetail(item); }
        }}
      >
        <div className="mkt-card-head">
          <MarketIcon item={item} failed={iconFailed} onFail={onIconFail} size={40} />
          <span className="mkt-card-title">
            <span className="mkt-card-name">{item.displayName || item.name}</span>
            {item.author && <span className="mkt-card-author">{item.author}</span>}
          </span>
        </div>
        <p className="mkt-card-desc">{item.descriptionZh || item.description || "暂无说明"}</p>
        <div className="mkt-card-foot">
          <span className="mkt-card-tags">
            {item.category && <Badge size="xs" tone="neutral">{item.category}</Badge>}
            {item.featured && <Badge size="xs" tone="warning">精选</Badge>}
          </span>
          <span className="mkt-card-ops" onClick={(e) => e.stopPropagation()}>
            {item.localConflict?(
              <button type="button" className="btn btn-ghost btn-sm" onClick={goManage}>核对已安装</button>
            ):showInstall ? (
              <button
                type="button"
                className="mkt-install"
                data-stage={stage}
                aria-label={stage === "done" ? `${item.displayName} 已安装` : `安装 ${item.displayName}`}
                disabled={busy!==null || justDone}
                onClick={() => void installItem(item)}
              >
                <span className="mkt-install-ic" aria-hidden>
                  <IconPlus size={14} className="mkt-i-idle" />
                  <IconSpinner size={14} className="mkt-i-busy" />
                  <IconCheck size={14} className="mkt-i-done" />
                </span>
                <span className="mkt-install-label" key={stage}>{stage === "done" ? "已安装" : stage === "busy" ? "安装中" : "安装"}</span>
              </button>
            ) : (
              <>
                <Menu
                  align="end"
                  trigger={
                    <button type="button" className="ui-icon-btn size-xs" aria-label="更多操作">
                      <IconMoreHorizontal size={15} />
                    </button>
                  }
                  entries={[
                    { label: "查看详情", onSelect: () => setDetail(item) },
                    ...(busy===null&&(item.kind==="plugin"||item.localId!=null)&&item.group !== "builtin" && item.source !== "builtin"
                      ? [{
                        label: item.kind === "plugin" ? "卸载" : "删除",
                        icon: <IconTrash size={12} />,
                        danger: true,
                        onSelect: () => setDropTarget(item),
                      }]
                      : []),
                  ]}
                />
                {(item.kind === "plugin" || item.localId != null) && (
                  <Switch
                    checked={!!item.enabled}
                    disabled={busy!==null}
                    onChange={() => void toggleEnabled(item)}
                    aria-label={`${item.displayName} 启用状态`}
                  />
                )}
              </>
            )}
          </span>
        </div>
      </div>
    );
  };
  return {
    kind, items, categories, marketUrl, loading, totals, microReload, page, lastPage, total, loadingMore, degraded,
    iconFailed, scrollRef, importInputRef, catsRef, catsOverflow, catsBefore, pageError, query, setQuery, category,
    setCategory, sort, setSort, detail, setDetail, busy, refreshing, dropTarget, setDropTarget, dialog, setDialog,
    fetchPage, switchKind, onScroll, onIconFail, visible, sections, showGroupTitles, marketKind, heroCount,
    installItem, goManage, toggleEnabled, doUninstall, importMicroAppPackage, onImportFilePicked, refresh, current,
    renderCard,recent,moreFailed,activation,setActivation,confirmToggle,uploading,packagePending,
  } as const;
}

export { useMarketPanelCatalog };
