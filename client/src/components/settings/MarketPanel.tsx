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
import { Suspense,lazy } from "react";
import { ConfirmDialog } from "../ConfirmDialog";
import { Modal } from "../Modal";
import { Button, Input, Segmented, Tooltip } from "../ui";
import { IconSearch, IconRefresh, IconPlus, IconDownload, IconTrash, IconArrowUpRight } from "../icons";
import { MarketDecor } from "./MarketDecor";
import { MicroAppsPanel } from "./MicroAppsPanel";
import { useMarketPanelCatalog } from "./MarketPanel.Catalog";
import { KINDS, MarketIcon, openExternal, renderHero } from "./MarketPanel.shared";
import { ActionDialogs } from "./MarketPanel.dialogs";

const VueMarket=lazy(()=>import("../../plugins/MarketPort").then(m=>({default:m.MarketPage})));
export function MarketPanel() {
  if(new URLSearchParams(window.location.search).get("legacy")==="1")return <MarketHost/>;
  return <Suspense fallback={<div className="market-panel" aria-busy="true"/>}><VueMarket/></Suspense>;
}
export function MarketHost({views}:{views?:typeof import("../../plugins/MarketPort").marketViews}) {
  const fromCatalog = useMarketPanelCatalog();
  const {
    kind, items, categories, marketUrl, loading, totals, microReload, page, lastPage, total, loadingMore, degraded,
    iconFailed, scrollRef, importInputRef, catsRef, catsOverflow, catsBefore, pageError, query, setQuery, category,
    setCategory, sort, setSort, detail, setDetail, busy, refreshing, dropTarget, setDropTarget, dialog, setDialog,
    fetchPage, switchKind, onScroll, onIconFail, visible, sections, showGroupTitles, marketKind, heroCount,
    installItem, goManage, toggleEnabled, doUninstall, importMicroAppPackage, onImportFilePicked, refresh, current,
    renderCard,activation,setActivation,confirmToggle,uploading,packagePending,
  } = fromCatalog;

  return (
    <div className="market-panel">
      {/* 顶部固定：类型分段（带计数）+ 搜索 + 已安装 + 主动作 */}
      {views?views.top(fromCatalog):<>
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
            disabled={kind==="microapp"&&packagePending} aria-busy={kind==="microapp"&&uploading}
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
        </div>
      </div>
      </>}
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
          <MicroAppsPanel query={query} reloadToken={microReload} render={views?.micro} />
        ) : (
        <>
        {views?views.body(fromCatalog):<>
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
        </>}
        </>
        )}
        </div>
      </div>

      {/* 详情 */}
      {views?views.detail(fromCatalog):<>
      <Modal
        open={detail !== null&&!dropTarget&&!activation}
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
            detail.localConflict ? (
              <button className="btn btn-primary btn-sm" onClick={goManage}>核对已安装</button>
            ) : detail.installed ? (
              <>
                {(detail.kind === "plugin" || detail.localId != null) && (
                  <button className="btn btn-ghost btn-sm" disabled={busy!==null}
                    onClick={() => void toggleEnabled(detail)}>
                    {detail.enabled ? "停用" : "启用"}
                  </button>
                )}
                <button className="btn btn-primary btn-sm" onClick={goManage}>前往管理 →</button>
                {(detail.kind === "plugin" || detail.localId != null) && detail.group !== "builtin" && detail.source !== "builtin" && (
                  <button className="btn btn-danger-ghost btn-sm" disabled={busy!==null} onClick={() => setDropTarget(detail)}>
                    <IconTrash size={12} /> {detail.kind === "plugin" ? "卸载" : "删除"}
                  </button>
                )}
              </>
            ) : (
              <button className="btn btn-primary btn-sm" disabled={busy!==null}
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
            {detail.localConflict&&<div className="market-detail-note" role="status">
              对应多个本机条目。请到「已安装」核对名称和来源，再操作。
            </div>}
            {!detail.localConflict&&detail.installKind !== "installed" && (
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

      </>}
      {/* 主动作对话框：按类型分派到既有导入 / 安装 / 扫描通道 */}
      <ActionDialogs
        render={views?.form}
        which={dialog}
        onClose={() => setDialog(null)}
        onDone={async () => {
          setDialog(null);
          // 微应用标签下（marketKind === null）这个弹窗根本打不开，守卫只是让类型收窄成立
          if (marketKind) await fetchPage(marketKind, 1, false);
        }}
      />

      <ConfirmDialog open={!!activation} title={activation?.kind==="plugin"?"启用插件":"启用连接器"}
        message={activation?.kind==="plugin"
          ?`启用「${activation.displayName||activation.name}」会同时开启它提供的技能和连接器。连接器可能启动本地服务或访问网络。`
          :`启用连接器「${activation?.displayName||activation?.name}」可能启动本地服务或访问网络。`}
        confirmLabel="继续" onCancel={()=>setActivation(null)}
        onConfirm={()=>{
          setActivation(null);
          if(activation)void confirmToggle(activation);
        }}/>
      <ConfirmDialog
        open={dropTarget !== null}
        title={dropTarget?.kind === "plugin" ? "卸载插件" : dropTarget?.kind === "skill" ? "删除技能" : "删除连接器"}
        message={
          dropTarget?.kind === "plugin"
            ? `将移除插件「${dropTarget?.displayName || dropTarget?.name}」的本地文件，并注销它提供的技能和连接器。\n\n此操作不可恢复（可重新安装）。`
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

export { TONES, toneOf } from "./MarketPanel.shared";
export { ActionDialogs } from "./MarketPanel.dialogs";
