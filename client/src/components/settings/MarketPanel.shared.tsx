import { type MarketCategoryFacet, type MarketItem, type MarketKind } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { KindMark, KIND_ACCENT, WaveUnderline } from "./MarketDecor";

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

/** 安装与启用分开；已存在的连接器保留先前选择，新登记项默认关闭。 */
function installNotice(o:{name:string;skills?:number;connectors?:number;enabled:boolean}):string{
  const members=[];
  if(o.skills)members.push(`${o.skills} 个技能`);
  if(o.connectors)members.push(`${o.connectors} 个连接器`);
  const count=members.length?"，包含 "+members.join("、"):"";
  return `已安装「${o.name}」${count}。插件当前${o.enabled?"已启用":"已停用"}，可在「已安装」中查看各项状态。`;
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

export {
    KINDS, MarketIcon, PAGE_SIZE, SEARCH_DEBOUNCE_MS, aggregateCategories, fuzzyHit, installNotice, notify,
    openExternal, renderHero,
  };
export type { MarketTab };
