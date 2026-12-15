/** 市场面板（plan-41-198 S2）：左面板「拓展」的市场视图。
 *
 * 设计参照 qoder 市场（https://qoder.com.cn/marketplace）：
 *  - 顶部：插件 / 技能 / 连接器 三标签 + 搜索 + 「已安装」筛选 + 主动作按钮（固定）；
 *  - 内容区独立滚动：`发现 <类型>` 标题区 + 分类条（含热门/最新）+ 三列卡片网格；
 *  - 卡片：图标 + 名称 + 中文描述（两行省略）；点击进入详情。
 *
 * 条目来源分级（后端 /market/catalog 标注 installKind）：
 *  - scan      本机扫描到、尚未安装 → 「安装」直接从本机目录安装；
 *  - market    仅在内置精选目录中 → 「前往市场获取」引导，不伪造仓库地址；
 *  - installed 已安装 → 启停 / 卸载（与设置页「扩展管理」同源）。
 *
 * 现有导入与扫描能力在此保留入口：插件（目录 / Git）、技能（本地导入 / 技能仓库 /
 * 扫描本机）、连接器（导入 JSON / 扫描本机 / 手动创建）。
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type MarketCategoryFacet, type MarketItem, type MarketKind } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { useNavIntentStore } from "../../store/navIntent";
import { ConfirmDialog } from "../ConfirmDialog";
import { Modal } from "../Modal";
import { Badge, Button, Input, Menu, Segmented, Switch, Textarea, Tooltip } from "../ui";
import {
  IconSearch, IconRefresh, IconPlus, IconDownload, IconTrash, IconFolder, IconMoreHorizontal, IconCheck, IconSpinner, IconArrowUpRight,
} from "../icons";
import { MarketDecor, KindMark, KIND_ACCENT, WaveUnderline } from "./MarketDecor";
import { MicroAppsPanel } from "./MicroAppsPanel";

/** plan-693-2868（D1 / D11）：第四标签「微应用」。
 *
 *  D11 明确「不扩 MarketKind」——`MarketKind` 是市场接口（`/api/market/*`）的类型，
 *  微应用走 `/api/microapps` + `/api/community`，两者不是同一套数据。
 *  所以这里另立一个**标签维度** `MarketTab`，市场三类仍是 `MarketKind`：
 *  UI 上一个分段控件切四栏，代码里只有 `microapp` 一支走不同的取数路径。 */
type MarketTab = MarketKind | "microapp";

/** 微应用的品类色：沿用引用 chip 的 `--pc-cyan`（P1 已定），不新增色相 */
const MICROAPP_PENCIL = "color-mix(in oklab, var(--pc-cyan) 42%, transparent)";

/** 标签元数据：市场三类 + 微应用。`key` 用 `MarketTab`，四栏共用一份渲染。 */
const KINDS: Array<{
  key: MarketTab; label: string; icon: React.ReactNode;
  hero: string;
  /** 副标题里的强调词（下方画手写标记线） */
  waveWord: string;
  /** 标记线颜色：取品类的"铅笔档"（比主色浅一档），它是标注而不是高亮 */
  waveColor: string;
}> = [
  { key: "plugin", label: "插件", icon: <KindMark kind="plugin" size={32} />,
    hero: "安装插件后，可在已安装列表管理它包含的技能与连接器。", waveWord: "已安装", waveColor: KIND_ACCENT.plugin.pencil },
  { key: "skill", label: "技能", icon: <KindMark kind="skill" size={32} />,
    hero: "技能会自动匹配任务，也可以在对话中输入 / 手动选择。", waveWord: "自动匹配", waveColor: KIND_ACCENT.skill.pencil },
  { key: "connector", label: "连接器", icon: <KindMark kind="connector" size={32} />,
    hero: "选择需要的服务，安装后在已安装列表配置并启用。", waveWord: "配置并启用", waveColor: KIND_ACCENT.connector.pencil },
  // plan-693-2868（D1）：第四栏。数据源与上面三类不同，见 MarketTab 注释
  { key: "microapp", label: "微应用", icon: <KindMark kind="microapp" size={32} />,
    hero: "可在侧边面板打开微应用，也可以在对话中输入 / 引用。", waveWord: "侧边面板", waveColor: MICROAPP_PENCIL },
];

/** 副标题渲染：把配置的强调词包进波浪容器（参考图里关键词下有一条手绘波浪线）。 */
function renderHero(k: { hero: string; waveWord: string; waveColor: string }) {
  const idx = k.hero.indexOf(k.waveWord);
  if (idx < 0) return k.hero;
  return (
    <>
      {k.hero.slice(0, idx)}
      <span className="mkt-wave-word">
        {k.waveWord}
        {/* chars：波浪宽度按词长自适应（plan-41-227），避免固定 viewBox 被过度压缩变形 */}
        <WaveUnderline color={k.waveColor} chars={k.waveWord.length} />
      </span>
      {k.hero.slice(idx + k.waveWord.length)}
    </>
  );
}

function notify(msg: string) { useChatStore.setState({ error: msg }); }

/** 安装成功的"可操作说明"（plan-59-286）。
 *  此前只报"已安装"，用户不知道接下来怎么用；这里一次说清可操作点：
 *  技能随任务自动匹配、连接器需手动启用、两者都能在对话里用 / 引用。 */
function installNotice(o: { name: string; skills?: number; connectors?: number }): string {
  const parts: string[] = [];
  if (o.skills) parts.push(`贡献 ${o.skills} 个技能（随任务自动匹配，也可用 / 引用）`);
  if (o.connectors) parts.push(`贡献 ${o.connectors} 个连接器（需在「设置 → 扩展管理」启用后生效）`);
  if (parts.length === 0) parts.push("可直接在对话中使用（用 / 引用）");
  return `已安装「${o.name}」：${parts.join("；")}。`;
}

function openExternal(url: string) {
  const w = window as Window & { chatcoderAPI?: { openExternal?: (u: string) => Promise<unknown> } };
  if (w.chatcoderAPI?.openExternal) void w.chatcoderAPI.openExternal(url);
  else window.open(url, "_blank");
}

/** 卡片图标配色：按名称取稳定色相（同一插件每次渲染同色）；导出供设置页扩展管理复用 */
export const TONES = ["blue", "green", "orange", "purple", "red"] as const;
export function toneOf(name: string): string {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) % 997;
  return TONES[h % TONES.length];
}

/** plan-41-225：条目图标——远端有 icon_url 时用真实图片，缺失或加载失败回退首字母色块。
 *  回退是必需的：远端图标可能 404 或被网络拦截，宁可显示色块也不能出现破图。 */
function MarketIcon({ item, failed, onFail, size = 24 }: {
  item: MarketItem;
  failed: Set<string>;
  onFail: (id: string) => void;
  size?: number;
}) {
  const style = { width: size, height: size };
  if (item.iconUrl && !failed.has(item.id)) {
    return (
      <img
        className="market-icon-img"
        style={style}
        src={item.iconUrl}
        alt=""
        loading="lazy"
        onError={() => onFail(item.id)}
      />
    );
  }
  return (
    <span className="market-icon-letter" style={style} data-tone={toneOf(item.name)} aria-hidden>
      {(item.displayName || item.name).trim().slice(0, 1).toUpperCase()}
    </span>
  );
}

/** 单页条目数（后端上限 60；40 兼顾首屏速度与滚动次数） */
const PAGE_SIZE = 40;
/** 搜索防抖：远端检索，避免逐键打后端 */
const SEARCH_DEBOUNCE_MS = 400;

/** plan-41-226：分类兑底聚合。
 *  远端 facets 在条目少的类型下（插件 109 条 / 连接器 278 条）经常为空，
 *  分类条就只剩「全部/精选」——用户反馈「没有插件的筛选项」。
 *  这里从已加载条目按分类聚合，保证每个标签页都有可用的筛选；
 *  筛选时把该值当远端 category 参数透传（分类 code 与远端同源，可直接用）。 */
function aggregateCategories(list: MarketItem[]): MarketCategoryFacet[] {
  const map = new Map<string, { label: string; count: number }>();
  for (const it of list) {
    // 本机项（内置 / 已安装）不参与分类聚合：它们不属于远端分类体系
    if (it.group) continue;
    // 筛选要用远端 code（category 已本地化成中文，不能拿它去查远端）
    const code = (it.categoryCode || it.category || "").trim();
    if (!code) continue;
    const prev = map.get(code);
    map.set(code, { label: it.category || code, count: (prev?.count ?? 0) + 1 });
  }
  return [...map.entries()]
    .map(([code, v]) => ({ code, label: v.label, count: v.count }))
    .sort((a, b) => b.count - a.count);
}

/** plan-284-1451：模糊搜索。
 *  远端检索是关键词匹配，用户少打几个字（如 `chromedev`、`qoder cred`）就搜不到；
 *  这里在已加载结果上再叠一层模糊匹配：分词后每个词都要命中（子串或子序列），
 *  全部词命中才算匹配 —— 比单关键词更贴合"边想边打"的检索习惯。 */
function isSubsequence(needle: string, hay: string): boolean {
  let i = 0;
  for (let j = 0; j < hay.length && i < needle.length; j++) {
    if (hay[j] === needle[i]) i++;
  }
  return i >= needle.length;
}

function fuzzyHit(text: string, query: string): boolean {
  const hay = text.toLowerCase();
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (terms.length === 0) return true;
  return terms.every((t) => hay.includes(t) || isSubsequence(t, hay));
}

export function MarketPanel() {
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
  const catsRef = useRef<HTMLDivElement>(null);
  const [catsOverflow, setCatsOverflow] = useState(false);
  const [catsBefore, setCatsBefore] = useState(false);
  const latestPage = useRef(0);
  const [pageError, setPageError] = useState(false);
  const [query, setQuery] = useState("");
  /** 已选分类 code（"" = 全部；"__featured__" = 精选，本地过滤） */
  const [category, setCategory] = useState("");
  const [sort, setSort] = useState<"hot" | "new">("hot");
  const [detail, setDetail] = useState<MarketItem | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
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
    const request = ++latestPage.current;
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
      const nextItems = append
        ? [...itemsRef.current, ...(res.items ?? [])]
        : (res.items ?? []);
      setItems(nextItems);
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
      setPageError(true);
      notify("加载市场失败：" + String(e));
    } finally {
      if (request === latestPage.current) { setLoadingMore(false); setLoading(false); }
    }
  }, []);

  /** 查询条件变化 → 重置到第 1 页重新拉取。
   *  搜索词防抖 400ms 并走**远端**（全库检索）：43,710 条不可能在本地过滤。
   *  plan-693-2868（P4）：第四标签「微应用」不走市场接口（D11），由 MicroAppsPanel 自己取数，
   *  这里直接跳过——否则会拿微应用当市场类型打一次必然失败的 /market/browse。 */
  useEffect(() => {
    latestPage.current++;
    setLoadingMore(false);
    setPageError(false);
    setLoading(kind !== "microapp");
    if (kind === "microapp") return;
    queryRef.current = { kind, query: query.trim(), category, sort };
    const delay = query.trim() ? SEARCH_DEBOUNCE_MS : 0;
    const timer = window.setTimeout(() => { void fetchPage(kind, 1, false); }, delay);
    return () => window.clearTimeout(timer);
  }, [kind, query, category, sort, fetchPage]);

  /** 切换类型：分类回退「全部」（分类集合随类型变化），保留搜索词（跨类型检索意图延续） */
  const switchKind = (k: MarketTab) => {
    if (k === kind) return;
    setCategory("");
    if (catsRef.current) catsRef.current.scrollLeft = 0;
    setDetail(null);
    setItems([]);
    setPage(1);
    setKind(k);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;
  };

  /** 无限滚动：距底 400px 且还有下一页时追加加载（微应用标签不分页） */
  const onScroll = () => {
    if (kind === "microapp") return;
    const el = scrollRef.current;
    if (!el || loading || loadingMore) return;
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

  /** plan-41-225：安装条目到本机（用户要求「点击就安装，不跳浏览器」）。
   *  - 本机扫描到的插件（installKind=scan）→ 直接用它的本地目录安装；
   *  - 远端条目 → 走后端 /market/install：技能下载技能包落盘入库、插件下载包并复用
   *    既有插件安装流程、连接器写 MCP 配置（默认不启用，由用户在扩展管理开启）。 */
  const installItem = async (item: MarketItem) => {
    setBusy(item.id);
    try {
      // 连接器默认不启用，插件/技能安装即生效——乐观更新要按此区分，否则开关会显示成已启用
      let enabledAfter = item.kind !== "connector";
      if (item.installKind === "scan" && item.path) {
        const res = await api.pluginInstallDir(item.path);
        notify(installNotice({
          name: item.displayName, skills: res.skills, connectors: res.connectorCount,
        }));
      } else {
        // 远端 id：从 `<kind>:<ident>` 拆出（ident 自身可能含冒号，故只切第一段）
        const ident = item.id.includes(":") ? item.id.slice(item.id.indexOf(":") + 1) : item.id;
        const res = await api.marketInstall({
          kind: item.kind, ident,
          displayName: item.displayName, description: item.description,
        });
        if (typeof res.enabled === "boolean") enabledAfter = res.enabled;
        if (res.kind === "connector") {
          notify(`已添加连接器「${res.name}」：需在「设置 → 扩展管理」启用后生效，对话中可用 / 引用。`);
        } else if (res.kind === "plugin") {
          notify(installNotice({
            name: res.name, skills: res.skills, connectors: res.connectorCount,
          }));
        } else {
          notify(`已安装技能「${res.name}」：随任务自动匹配，也可在对话中用 / 引用。`);
        }
      }
      // plan-284-1450：先就地把条目切成「已安装」，列表与详情按钮立即变化，
      // 不再等重新拉取（用户反馈：安装完成后列表仍显示「安装」）。
      const patch = (it: MarketItem): MarketItem =>
        it.id === item.id
          ? { ...it, installed: true, enabled: enabledAfter, installKind: "installed" }
          : it;
      setItems((prev) => prev.map(patch));
      setDetail((prev) => (prev && prev.id === item.id ? patch(prev) : prev));
      setRecent(item.id);
      window.clearTimeout(recentTimer.current);
      recentTimer.current = window.setTimeout(() => setRecent(null), 1600);
      if (marketKind) await fetchPage(marketKind, 1, false);
      await useChatStore.getState().loadBootstrap();
    } catch (e) {
      // 后端对失败场景返回 400 + 中文可读原因，直接展示而不再裹一层技术错
      notify(`安装失败：${String(e)}`);
    } finally { setBusy(null); }
  };

  /** 前往「设置 → 扩展管理」管理已安装项（市场页只负责发现与获取） */
  const goManage = () => {
    setDetail(null);
    window.dispatchEvent(new CustomEvent("chatcoder:open-settings", { detail: { tab: "extensions" } }));
  };

  /** plan-284-1451：启停按品类分派（插件用名称，技能/连接器用本机记录 id），
   *  并**就地**更新行内开关，避免等重新拉取导致滑块回跳。 */
  const toggleEnabled = async (item: MarketItem) => {
    setBusy(item.id);
    const next = !item.enabled;
    try {
      if (item.kind === "plugin") await api.pluginSetEnabled(item.name, next);
      else if (item.kind === "skill" && item.localId != null) await api.updateSkill(item.localId, { is_active: next });
      else if (item.kind === "connector" && item.localId != null) await api.updateMcpServer(item.localId, { is_active: next });
      const patch = (it: MarketItem): MarketItem => (it.id === item.id ? { ...it, enabled: next } : it);
      setItems((prev) => prev.map(patch));
      setDetail((prev) => (prev && prev.id === item.id ? patch(prev) : prev));
      await useChatStore.getState().loadBootstrap();
    } catch (e) { notify(String(e)); }
    finally { setBusy(null); }
  };

  /** 卸载 / 删除已安装条目（三点菜单入口）。三类同源，均走既有删除通道。 */
  const doUninstall = async () => {
    const t = dropTarget;
    setDropTarget(null);
    if (!t) return;
    setBusy(t.id);
    try {
      if (t.kind === "plugin") await api.pluginUninstall(t.name);
      else if (t.kind === "skill" && t.localId != null) await api.deleteSkill(t.localId);
      else if (t.kind === "connector" && t.localId != null) await api.deleteMcpServer(t.localId);
      setDetail(null);
      // 就地改回未安装，随后拉取校准（远端仍是同一分类，不需要整页重排）
      const patch = (it: MarketItem): MarketItem =>
        it.id === t.id ? { ...it, installed: false, enabled: false, installKind: "remote", localId: undefined } : it;
      setItems((prev) => prev.map(patch));
      if (marketKind) await fetchPage(marketKind, 1, false);
      await useChatStore.getState().loadBootstrap();
    } catch (e) { notify(String(e)); }
    finally { setBusy(null); }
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
    if (!input) return;
    input.value = ""; // 允许连续导入同一个文件（否则 change 不触发）
    input.click();
  };

  /** 文件选中 → 上传 → 刷新清单（微应用标签自己取数，这里递重载信号）。 */
  const onImportFilePicked = async (file: File | undefined) => {
    if (!file) return;
    setLoading(true);
    try {
      const res = await api.importMicroApp(file);
      notify(res.message || `已导入 ${res.appId}@${res.version}`);
      setMicroReload((n) => n + 1);
      await useChatStore.getState().loadBootstrap();
    } catch (e) {
      // 后端对 409 / 413 / 422 都给中文可读原因（routers/microapps.py），原样展示
      notify(`导入失败：${String(e)}`);
    } finally {
      setLoading(false);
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
      await useChatStore.getState().loadBootstrap();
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
            {showInstall ? (
              <button
                type="button"
                className="mkt-install"
                data-stage={stage}
                aria-label={stage === "done" ? `${item.displayName} 已安装` : `安装 ${item.displayName}`}
                disabled={installing || justDone}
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
                    ...(item.group !== "builtin" && item.source !== "builtin"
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
                    disabled={busy === item.id}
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

  return (
    <div className="market-panel">
      {/* 顶部固定：类型分段（带计数）+ 搜索 + 已安装 + 主动作 */}
      <div className="mkt-topbar">
        <Segmented
          value={kind}
          onChange={switchKind}
          aria-label="拓展类型"
          options={KINDS.map((k) => ({ value: k.key, label: k.label, count: totals[k.key] }))}
        />
        <div className="mkt-topbar-right">
          {/* plan-284-1451：刷新入口（点击图标转动并重拉当前查询） */}
          <Tooltip content="刷新市场内容" side="bottom">
            <button
              type="button"
              className={"ui-icon-btn mkt-refresh" + (refreshing ? " is-spinning" : "")}
              aria-label="刷新市场内容"
              disabled={refreshing}
              onClick={() => void refresh()}
            >
              <IconRefresh size={15} />
            </button>
          </Tooltip>
          <Input
            clearable
            prefix={<IconSearch size={14} />}
            wrapClassName="mkt-search"
            placeholder="搜索拓展"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索市场"
          />
          <button
            type="button"
            className="btn btn-ghost btn-md"
            onClick={() => {
              // plan-41-226：按用户要求——「已安装」跳转到设置页的扩展管理界面。
              // 市场页只负责发现与获取，管理集中在设置页（避免两处都能管理造成职责重叠）。
              // plan-284-1452：按钮不再显示个数（用户要求"右上角已安装不用展示个数"）。
              window.dispatchEvent(new CustomEvent("chatcoder:open-settings", { detail: { tab: "extensions" } }));
            }}
          >
            已安装
            <IconArrowUpRight size={13} />
          </button>
          <button
            type="button"
            className="btn btn-primary btn-md"
            // plan-693-2868（P4）：微应用标签的主动作是「导入包」（POST /api/microapps/import）；
            // 市场三类的导入弹窗只覆盖插件/技能/连接器，微应用不混进去（导入通道完全不同）。
            onClick={() => {
              if (kind === "microapp") { importMicroAppPackage(); return; }
              setDialog(kind);
            }}
          >
            <IconPlus size={14} />
            {kind === "plugin" ? "安装插件"
              : kind === "skill" ? "导入技能"
                : kind === "microapp" ? "导入微应用包" : "添加连接器"}
          </button>
          {/* 隐藏的包选择器：微应用导入只认 File（multipart），见 importMicroAppPackage 注释 */}
          <input
            ref={importInputRef}
            type="file"
            accept=".ccapp,.zip"
            className="mkt-hidden-file"
            aria-hidden
            tabIndex={-1}
            onChange={(e) => void onImportFilePicked(e.target.files?.[0])}
          />
        </div>
      </div>

      {/* 内容区独立滚动（头部固定；滚到底部自动加载下一页） */}
      <div className="market-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="market-inner">
        <div className="market-hero">
          <div className="market-hero-text">
            <h1 className="market-hero-title">
              {current.icon}
              {current.label}市场
              {heroCount > 0 && <span className="market-hero-total">{heroCount.toLocaleString()} 个</span>}
            </h1>
            {/* key=kind：切标签时重挂载副标题，使手绘线动画随之重播 */}
            <p className="market-hero-sub" key={kind}>
              {renderHero(current)}
            </p>
            {degraded && kind !== "microapp" && (
              <div className="market-degraded">网络暂不可用，以下为本机已缓存/已安装内容，联网后自动更新</div>
            )}
          </div>
          {/* 装饰卡片组（plan-41-226）：市场三类各有造型卡片；微应用没有这套插画，
              这里**连容器一起不渲染**——只留空容器会在标题右侧留出一块空白（plan-693-2868 回归修复）。 */}
          {kind !== "microapp" && (
            <div className="market-hero-art" aria-hidden>
              <MarketDecor kind={kind} />
            </div>
          )}
        </div>

        {/* plan-693-2868（P4）：微应用标签 = 独立内容区（自有取数 / 注入 / 发布 / 撤回）。
            分类条、排序、卡片网格都属于市场三类的接口口径，微应用不适用，直接不渲染。 */}
        {kind === "microapp" ? (
          <MicroAppsPanel query={query} reloadToken={microReload} />
        ) : (
        <>
        {/* 分类：一行胶囊横向滚动（分类很多时不再折成三行挤占首屏）+ 排序分段 */}
        <div className="mkt-filters">
          <div className={"mkt-cats" + (catsOverflow ? " is-overflow" : "") + (catsBefore ? " has-before" : "")}
            ref={catsRef} role="group" aria-label="分类" onKeyDown={(e) => {
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(e.key)) return;
              const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button.mkt-cat"));
              const idx = items.indexOf(e.target as HTMLButtonElement);
              if (idx < 0) return;
              e.preventDefault();
              const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
                : Math.min(items.length - 1, Math.max(0, idx + (e.key === "ArrowRight" ? 1 : -1)));
              items[next].focus();
              items[next].scrollIntoView({ inline: "nearest", block: "nearest" });
            }}>
            {/* 分类来自远端 facets（code 透传远端，覆盖全库筛选）；精选为本地开关 */}
            <button type="button" aria-pressed={category === ""} className={"mkt-cat" + (category === "" ? " is-on" : "")} onClick={() => setCategory("")}>全部</button>
            <button type="button" aria-pressed={category === "__featured__"} className={"mkt-cat" + (category === "__featured__" ? " is-on" : "")} onClick={() => setCategory("__featured__")}>精选</button>
            {categories.map((c) => (
              <button
                key={c.code || c.label}
                type="button"
                aria-pressed={category === c.code}
                className={"mkt-cat" + (category === c.code ? " is-on" : "")}
                onClick={() => setCategory(c.code)}
              >
                {c.label}
                {c.count > 0 && <span className="mkt-cat-count">{c.count > 999 ? `${Math.round(c.count / 1000)}k` : c.count}</span>}
              </button>
            ))}
          </div>
          {/* 筛选行只放筛选与排序——结果数不在这里（它属于"规模"，见标题行徽标） */}
          <Segmented
            size="sm"
            value={sort}
            onChange={setSort}
            aria-label="排序"
            options={[{ value: "hot", label: "热门" }, { value: "new", label: "最新" }]}
          />
        </div>

        {/* 首屏 / 切类型时的骨架卡：形状与真实卡片一致，避免加载完成时整页跳动 */}
        {loading && items.length === 0 && (
          <div className="mkt-grid" aria-busy="true" aria-label="正在加载">
            {Array.from({ length: 9 }, (_, i) => (
              <div className="mkt-card is-skeleton" key={i} style={{ ["--i" as string]: i }}>
                <div className="mkt-card-head"><span className="mkt-sk mkt-sk-ic" /><span className="mkt-card-title"><span className="mkt-sk mkt-sk-line" style={{ width: "58%" }} /><span className="mkt-sk mkt-sk-line is-sm" style={{ width: "32%" }} /></span></div>
                <span className="mkt-sk mkt-sk-line" style={{ width: "96%" }} />
                <span className="mkt-sk mkt-sk-line" style={{ width: "72%" }} />
                <div className="mkt-card-foot"><span className="mkt-sk mkt-sk-pill" /><span className="mkt-sk mkt-sk-btn" /></div>
              </div>
            ))}
          </div>
        )}
        {pageError && (
          <div className="market-empty" role="alert">
            未能更新市场内容。<Button variant="secondary" size="sm" onClick={() => void fetchPage(kind, 1, false)}>重试</Button>
          </div>
        )}
        {!loading && !pageError && visible.length === 0 && (
          <div className="market-empty">
            {`没有匹配「${query || "当前筛选"}」的${current.label}`}
          </div>
        )}
        {/* 卡片网格：连接器页按「内置 / 本机已安装 / 市场精选」分组渲染；
            技能与插件页不分段（用户要求），已安装条目靠置顶表达。 */}
        {visible.length > 0 && sections.map((sec) => (
          <section className="market-section" key={sec.key}>
            {showGroupTitles && sec.label && (
              <div className="market-group-title">{sec.label}</div>
            )}
            <div aria-busy={loading} className={"mkt-grid" + (loading ? " is-loading" : "")}>{sec.items.map((it, i) => renderCard(it, i))}</div>
          </section>
        ))}
        {loadingMore && <div className="market-more">正在加载更多…</div>}
        {!loadingMore && !loading && page < lastPage && (
          <div className="market-more">已显示 {items.length} / {total.toLocaleString()}，继续下滑加载更多</div>
        )}
        {!loadingMore && !loading && page >= lastPage && items.length > 0 && (
          <div className="market-more">已到底部（共 {total.toLocaleString()} 条）</div>
        )}
        </>
        )}
        </div>
      </div>

      {/* 详情 */}
      <Modal
        open={detail !== null}
        onClose={() => setDetail(null)}
        title={
          detail ? (
            <span className="market-detail-title">
              {/* plan-284-1450：详情头部用真实市场图标（缺图时自动回退首字母色块） */}
              <MarketIcon item={detail} failed={iconFailed} onFail={onIconFail} size={30} />
              <span>{detail.displayName || detail.name}</span>
              {detail.version && <span className="market-detail-ver">v{detail.version}</span>}
            </span>
          ) : (
            "详情"
          )
        }
        subtitle={detail
          ? [detail.category, detail.author, detail.downloads ? `${detail.downloads} 次获取` : null]
              .filter(Boolean).join(" · ")
          : undefined}
        width={640}
        footer={
          detail ? (
            detail.installed ? (
              <>
                {(detail.kind === "plugin" || detail.localId != null) && (
                  <button className="btn btn-ghost btn-sm" disabled={busy === detail.id}
                    onClick={() => void toggleEnabled(detail)}>
                    {detail.enabled ? "停用" : "启用"}
                  </button>
                )}
                <button className="btn btn-primary btn-sm" onClick={goManage}>前往管理 →</button>
                {(detail.kind === "plugin" || detail.localId != null) && detail.group !== "builtin" && detail.source !== "builtin" && (
                  <button className="btn btn-danger-ghost btn-sm" onClick={() => setDropTarget(detail)}>
                    <IconTrash size={12} /> {detail.kind === "plugin" ? "卸载" : "删除"}
                  </button>
                )}
              </>
            ) : (
              <button className="btn btn-primary btn-sm" disabled={busy === detail.id}
                onClick={() => void installItem(detail)}>
                <IconDownload size={12} /> {busy === detail.id ? "安装中…" : "安装到本机"}
              </button>
            )
          ) : null
        }
      >
        {detail && (
          <div className="market-detail">
            <p className="market-detail-desc">{detail.descriptionZh || detail.description || "暂无说明"}</p>
            {(detail.tags || []).length > 0 && (
              <div className="market-detail-tags">
                {(detail.tags || []).map((t) => <span key={t} className="market-tag">{t}</span>)}
              </div>
            )}
            {detail.installKind !== "installed" && (
              <div className="market-detail-note">
                安装后可在「设置 → 扩展管理」中启停或卸载。
                {detail.kind === "connector" && "连接器默认不启用，需手动开启后生效。"}
              </div>
            )}
            {/* 保留市场页面入口作为兜底（极少数条目无包可供本机安装时） */}
            {marketUrl && (
              <button className="market-detail-marketlink" onClick={() => openExternal(marketUrl)}>
                在浏览器中查看该市场
              </button>
            )}
            <div className="market-detail-facts">
              <div className="market-fact"><span className="market-fact-k">类型</span><span className="market-fact-v">{current.label}</span></div>
              <div className="market-fact"><span className="market-fact-k">分类</span><span className="market-fact-v">{detail.category}</span></div>
              {detail.source && <div className="market-fact"><span className="market-fact-k">来源</span><span className="market-fact-v">{detail.source}</span></div>}
              {(detail.skills || []).length > 0 && (
                <div className="market-fact"><span className="market-fact-k">贡献技能</span><span className="market-fact-v">{(detail.skills || []).join("、")}</span></div>
              )}
              {detail.path && (
                <div className="market-fact"><span className="market-fact-k">本机目录</span><span className="market-fact-v mono">{detail.path}</span></div>
              )}
            </div>
          </div>
        )}
      </Modal>

      {/* 主动作对话框：按类型分派到既有导入 / 安装 / 扫描通道 */}
      <ActionDialogs
        which={dialog}
        onClose={() => setDialog(null)}
        onDone={async () => {
          setDialog(null);
          // 微应用标签下（marketKind === null）这个弹窗根本打不开，守卫只是让类型收窄成立
          if (marketKind) await fetchPage(marketKind, 1, false);
          await useChatStore.getState().loadBootstrap();
        }}
      />

      <ConfirmDialog
        open={dropTarget !== null}
        title={dropTarget?.kind === "plugin" ? "卸载插件" : dropTarget?.kind === "skill" ? "删除技能" : "删除连接器"}
        message={
          dropTarget?.kind === "plugin"
            ? `将移除插件「${dropTarget?.displayName || dropTarget?.name}」的本地文件，并注销它贡献的技能。\n\n此操作不可恢复（可重新安装）。`
            : `将从本机删除「${dropTarget?.displayName || dropTarget?.name}」。\n\n此操作不可恢复（可重新安装）。`
        }
        confirmLabel={dropTarget?.kind === "plugin" ? "卸载" : "删除"}
        danger
        onCancel={() => setDropTarget(null)}
        onConfirm={() => void doUninstall()}
      />
    </div>
  );
}

/* ── 主动作对话框（插件安装 / 技能导入 / 连接器添加）──
 * plan-41-198 S3：导出供设置页「扩展管理」复用，保证两处的导入/扫描通道完全一致。 */
export function ActionDialogs({ which, onClose, onDone }: {
  which: null | "plugin" | "skill" | "connector";
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  // 插件：目录 / Git
  const [pluginPath, setPluginPath] = useState("");
  const [gitUrl, setGitUrl] = useState("");
  // 技能：本地导入路径与模式 + 仓库 URL + 扫描
  const [skillPath, setSkillPath] = useState("");
  const [skillMode, setSkillMode] = useState<"copy" | "link">("link");
  const [repoUrl, setRepoUrl] = useState("");
  // 连接器：JSON 文本 + 手动创建
  const [mcpJson, setMcpJson] = useState("");
  const [mcpError, setMcpError] = useState<string | null>(null);

  useEffect(() => {
    if (!which) {
      setPluginPath(""); setGitUrl(""); setSkillPath(""); setRepoUrl(""); setMcpJson(""); setMcpError(null);
    }
  }, [which]);

  if (!which) return null;

  const pickDir = async (setter: (v: string) => void) => {
    const dir = await window.chatcoderAPI?.selectDirectory?.();
    if (dir) setter(dir);
  };

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    try { await fn(); await onDone(); }
    catch (e) { notify(String(e)); }
    finally { setBusy(false); }
  };

  const importMcpJson = async () => {
    setMcpError(null);
    const parsed = JSON.parse(mcpJson);
    const servers = parsed?.mcpServers ?? parsed;
    if (typeof servers !== "object" || servers === null) {
      throw new Error("无效的 MCP 配置：需包含 mcpServers 键或为服务器对象");
    }
    let count = 0;
    for (const [name, cfgRaw] of Object.entries(servers as Record<string, unknown>)) {
      const cfg = (cfgRaw || {}) as Record<string, unknown>;
      await api.createMcpServer({
        name: String(name),
        transport: String(cfg.type || cfg.transport || "stdio"),
        command: cfg.command ? String(cfg.command) : undefined,
        args: Array.isArray(cfg.args) ? (cfg.args as string[]) : undefined,
        env: (cfg.env && typeof cfg.env === "object") ? (cfg.env as Record<string, string>) : undefined,
        url: cfg.url ? String(cfg.url) : undefined,
        is_active: false,
      });
      count += 1;
    }
    notify(`已导入 ${count} 个连接器（默认未启用，可在扩展管理中开启）`);
  };

  if (which === "plugin") {
    return (
      <Modal
        open
        onClose={onClose}
        title="安装插件"
        subtitle="从本地目录或 Git 仓库安装；插件贡献的技能会自动并入技能列表"
        width={620}
        footer={
          <>
            <button className="btn btn-ghost btn-sm" onClick={onClose}>取消</button>
            <button className="btn btn-primary btn-sm" disabled={busy || (!pluginPath.trim() && !gitUrl.trim())}
              onClick={() => void run(async () => {
                if (gitUrl.trim()) await api.pluginInstallGit(gitUrl.trim());
                else await api.pluginInstallDir(pluginPath.trim());
                notify("插件安装完成");
              })}>
              {busy ? "安装中…" : "安装"}
            </button>
          </>
        }
      >
        <div className="market-form">
          <div className="market-form-row">
            <label>本地目录（需包含 plugin.json）</label>
            <div className="market-form-inline">
              <Input placeholder="例如 D:\\plugins\\my-plugin" value={pluginPath}
                onChange={(e) => { setPluginPath(e.target.value); setGitUrl(""); }} />
              <button className="btn btn-ghost btn-sm" onClick={() => void pickDir(setPluginPath)}>
                <IconFolder size={13} /> 选择
              </button>
            </div>
          </div>
          <div className="market-form-row">
            <label>或 Git 仓库地址</label>
            <Input placeholder="例如 https://github.com/user/plugin.git" value={gitUrl}
              onChange={(e) => { setGitUrl(e.target.value); setPluginPath(""); }} />
          </div>
        </div>
      </Modal>
    );
  }

  if (which === "skill") {
    return (
      <Modal
        open
        onClose={onClose}
        title="导入技能"
        subtitle="支持本地目录 / 单个 Markdown、云端技能仓库（Git），以及扫描本机已装技能"
        width={620}
        footer={
          <>
            <button className="btn btn-ghost btn-sm" onClick={onClose}>取消</button>
            <button className="btn btn-primary btn-sm" disabled={busy || (!skillPath.trim() && !repoUrl.trim())}
              onClick={() => void run(async () => {
                if (repoUrl.trim()) {
                  await api.createSkillRepo({ url: repoUrl.trim() });
                  notify("技能仓库已添加，可在「设置 → 扩展管理」中同步并导入其技能");
                } else {
                  const res = await api.importLocalSkill({ path: skillPath.trim(), mode: skillMode });
                  notify(`已导入 ${res.count} 个技能${res.skipped.length ? `（跳过重名 ${res.skipped.length} 个）` : ""}`);
                }
              })}>
              {busy ? "处理中…" : "导入"}
            </button>
          </>
        }
      >
        <div className="market-form">
          <div className="market-form-row">
            <label>本地路径（目录或 .md 文件）</label>
            <div className="market-form-inline">
              <Input placeholder="例如 D:\\skills 或 D:\\skills\\review.md" value={skillPath}
                onChange={(e) => { setSkillPath(e.target.value); setRepoUrl(""); }} />
              <button className="btn btn-ghost btn-sm" onClick={() => void pickDir(setSkillPath)}>
                <IconFolder size={13} /> 选择
              </button>
            </div>
          </div>
          <div className="market-form-row">
            <label>导入方式</label>
            <div className="market-chips">
              <button type="button" className={"market-chip" + (skillMode === "link" ? " on" : "")}
                onClick={() => setSkillMode("link")}>链接（不复制文件）</button>
              <button type="button" className={"market-chip" + (skillMode === "copy" ? " on" : "")}
                onClick={() => setSkillMode("copy")}>复制到应用目录</button>
            </div>
          </div>
          <div className="market-form-row">
            <label>或云端技能仓库（Git 地址）</label>
            <Input placeholder="例如 https://github.com/user/skills.git" value={repoUrl}
              onChange={(e) => { setRepoUrl(e.target.value); setSkillPath(""); }} />
          </div>
          <div className="market-form-actions">
            <button className="btn btn-ghost btn-sm" disabled={busy}
              onClick={() => void run(async () => {
                const res = await api.scanSkills();
                notify(`已扫描本机技能目录（新增 ${res.added ?? 0} 个）`);
              })}>
              <IconRefresh size={13} /> 扫描本机技能目录
            </button>
          </div>
        </div>
      </Modal>
    );
  }

  // connector
  return (
    <Modal
      open
      onClose={onClose}
      title="添加连接器"
      subtitle="支持粘贴标准 mcpServers JSON、扫描本机已配置的 MCP 服务器"
      width={640}
      footer={
        <>
          <button className="btn btn-ghost btn-sm" onClick={onClose}>取消</button>
          <button className="btn btn-primary btn-sm" disabled={busy || !mcpJson.trim()}
            onClick={() => void run(async () => {
              try { await importMcpJson(); }
              catch (e) { setMcpError(String(e)); }
            })}>
            {busy ? "导入中…" : "确认导入"}
          </button>
        </>
      }
    >
      <div className="market-form">
        <div className="market-form-row">
          <label>MCP JSON 配置</label>
          <Textarea rows={8} className="market-json" placeholder={'{\n  "mcpServers": {\n    "server-name": { "command": "npx", "args": ["-y", "some-mcp"] }\n  }\n}'}
            value={mcpJson} onChange={(e) => setMcpJson(e.target.value)} aria-label="MCP JSON 配置" />
          {mcpError && <div className="market-form-error">{mcpError}</div>}
        </div>
        <div className="market-form-actions">
          <button className="btn btn-ghost btn-sm" disabled={busy}
            onClick={() => void run(async () => {
              const candidates = await api.scanMcpServers();
              if (candidates.length === 0) { notify("本机未发现可导入的 MCP 配置"); return; }
              let n = 0;
              for (const c of candidates) {
                await api.createMcpServer({
                  name: c.name, transport: c.transport, command: c.command || undefined,
                  args: c.args, env: c.env || undefined, url: c.url || undefined,
                  is_active: false, path: c.source_path || undefined,
                });
                n += 1;
              }
              notify(`已从本机配置导入 ${n} 个连接器（默认未启用）`);
            })}>
            <IconRefresh size={13} /> 扫描本机 MCP 配置
          </button>
        </div>
      </div>
    </Modal>
  );
}
