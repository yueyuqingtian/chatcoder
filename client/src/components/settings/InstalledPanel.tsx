/** 扩展管理（plan-41-198 S3）：设置 → 拓展。
 *
 * 与左面板「市场」的分工（用户要求）：
 *  - 左面板「拓展」= 市场视图（MarketPanel）：浏览与**安装/导入**；
 *  - 本页 = 已安装管理：只展示**已经安装**的插件 / 技能 / 连接器（+ 智能体计数），
 *    按来源分组，支持搜索、启停、卸载，并保留现有导入与扫描通道（+ 添加）。
 *
 * 设计参照图 4：标题区（扩展管理 + 副标题 + 前往市场）+ 计数标签 + 搜索 + 「+ 添加」
 * + 分组行式列表（图标 / 名称 / 描述 / 更多 / 开关）。
 */
import { Button, DadaLoader, Empty, Input, Menu, PageActions, Segmented, Select, Switch, Tooltip } from "../ui";
import {
    IconBox, IconPlug, IconPlus, IconRefresh, IconSearch, IconTrash, IconZap, IconGitBranch, IconSettings,
    IconInfo, IconStop,
  } from "../icons";
import { MicroAppSettings } from "./MicroAppSettings";
import { LocalExtensionsPort } from "../../plugins/LocalExtensionsPort";
import { CordisPluginsSection } from "./CordisPluginsSection";
import { InstalledDialogs } from "./InstalledDialogs";
import { useInstalledPanelInventory } from "./InstalledPanel.Inventory";
import { InstIcon, KIND_META, SOURCE_LABEL, type InstKind } from "./InstalledPanel.shared";

export function InstalledPanel() {
  const fromInventory = useInstalledPanelInventory();
  const {
    openConfig,loading,loadError,query,setQuery,kindFilter,setKindFilter,sourceFilter,setSourceFilter,
    busy,setDropTarget,setDetail,setDialog,includeDesktop,visibleDesktop,desktop,setRepoOpen,
    load,rows,sourceOptions,filtered,grouped,requestToggle,stopExternal,gotoMarket,scanSkills,scanMcp,
    showCordis,filterTabs,
  } = fromInventory;

  return (
    <div className="inst-page">
      {/* plan-114-450：标题区交还外层 PageShell（与其它设置页同一页头），「市场」放页头右上 */}
      <PageActions>
        <Button variant="secondary" size="sm" icon={<IconBox size={13} />} onClick={gotoMarket}>市场</Button>
      </PageActions>

      {/* plan-114-450：工具条参照 Qoder——左侧灰底分段标签（带计数），右侧来源筛选 + 搜索 + 添加 */}
      <div className="ui-toolbar inst-toolbar">
        <Segmented
          value={kindFilter}
          onChange={(v) => setKindFilter(v as "all" | InstKind)}
          aria-label="按类型筛选"
          options={filterTabs.map((c) => ({ value: c.key, label: c.label, count: c.n }))}
        />
        <div className="ui-toolbar-end">
          {/* 来源筛选（plan-41-226）：覆盖插件/技能/连接器的来源维度 */}
          {(sourceOptions.length>1||sourceFilter) && (
            <Select
              value={sourceFilter}
              onChange={setSourceFilter}
              options={[{ value: "", label: "全部来源" }, ...sourceOptions.map((s) => ({ value: s, label: s }))]}
              aria-label="按来源筛选"
            />
          )}
          <Input
            wrapClassName="ui-toolbar-search"
            prefix={<IconSearch size={14} />}
            placeholder="搜索已安装项"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label="搜索已安装项"
            clearable
          />
          <Menu
            align="end"
            trigger={<Button variant="primary" size="md" icon={<IconPlus size={14} />}>添加</Button>}
            entries={[
              { label: "安装插件（目录 / Git）", icon: <IconBox size={13} />, onSelect: () => setDialog("plugin") },
              { label: "导入技能（本地目录 / md）", icon: <IconZap size={13} />, onSelect: () => setDialog("skill") },
              { label: "技能仓库（Git 同步导入）", icon: <IconGitBranch size={13} />, onSelect: () => setRepoOpen(true) },
              { label: "添加连接器（JSON 导入）", icon: <IconPlug size={13} />, onSelect: () => setDialog("connector") },
              { divider: true, label: "" },
              // 扫描升为一级入口：此前藏在「导入技能」弹窗里，用户得先开弹窗才看得到
              { label: "扫描本机技能目录", icon: <IconRefresh size={13} />, onSelect: () => void scanSkills() },
              { label: "扫描本机 MCP 配置", icon: <IconRefresh size={13} />, onSelect: () => void scanMcp() },
              { divider: true, label: "" },
              { label: "刷新列表", icon: <IconRefresh size={13} />, onSelect: () => void load() },
            ]}
          />
        </div>
      </div>

      {/* plan-59-286：每类拓展的常驻使用说明——"装完之后怎么用"必须在界面里说清，
          否则用户装完不知道下一步（这是此前最影响可用性认知的缺口）。
          plan-693-2868（P4b）：微应用没有「启用」这一步，说明要直接讲「怎么用起来」——
          注入到输入框；界面在「拓展 → 微应用」里点卡片打开（外置的由宿主按需拉起进程）。 */}
      <div className="inst-hint">
        {kindFilter === "plugin"
          ? "市场插件与自带的技能、连接器一起启停。第三方插件的工具连接器单独管理。"
          : kindFilter === "skill"
            ? "技能随任务自动匹配（AI 按描述与触发条件选用），也可在对话中用 / 引用。"
            : kindFilter === "connector"
              ? "市场插件的连接器随插件一起启停。第三方插件共用的工具连接器需单独启用。"
              : kindFilter === "microapp"
                ? "微应用装上即可用，没有启用开关：在对话里用 / 注入引用；外置微应用的界面在「拓展 → 微应用」里点卡片打开。"
                : "技能会自动匹配任务，连接器需先启用。微应用可在侧边面板打开。"}
      </div>

      <div className="inst-scroll">
        {/* plan-693-2868（P3b / D1）：设置 → 拓展第四组的配置区——库位置 / 社区仓库 / 拉黑管理。
            只在选中「微应用」分类时出现：它是这一类自己的配置，混在「全部」里会挤掉主列表。
            位置在列表上方（先配置、再管理），符合「第一眼知道去哪儿改」。 */}
        {kindFilter === "microapp" && <MicroAppSettings />}
        {loading && rows.length === 0 && <div className="inst-loading"><DadaLoader label="正在加载已安装内容…" /></div>}
        {/* dsh 第三方插件：独立数据源（桌面端主进程），作为插件分组置顶——
            安装入口在已安装页第一眼可见；搜索词与页面搜索框共用。 */}
        {showCordis && !query && !sourceFilter && <LocalExtensionsPort />}
        {includeDesktop&&(!query||!!visibleDesktop) && (
          <div className="inst-dsh">
            <CordisPluginsSection embedded query={query} source={desktop} />
          </div>
        )}
        {/* plan-537-2262 S2：接口失败时给可重试的失败态，且失败期间不渲染任何「没装东西」的空态 */}
        {!loading && loadError.length > 0 && (
          <div className="ui-card">
            <Empty
              mood="think"
              title="部分内容加载失败"
              desc={`${loadError.join("；")}。列表可能不完整，检查服务状态后可重试。`}
              action={<Button variant="ghost" size="sm" onClick={() => void load()}>重试</Button>}
            />
          </div>
        )}
        {/* 空态分三种：搜索无结果 / 该类型未安装 / 全空；后两类带「前往市场」引导（plan-114-450 换成嗒嗒空状态）
            dsh 插件存在时不显示整页空态，否则会出现「装了第三方插件却提示没装」。
            plan-537-2262 S9：仅非搜索态保留该豁免——搜索词也匹配 dsh 插件，搜索无匹配时留白会让人以为没搜到结果。 */}
        {!loading && loadError.length === 0 && filtered.length === 0 && !visibleDesktop && (
          <div className="ui-card">
            {query||sourceFilter ? (
              <Empty mood="think" title={query?`没有匹配「${query}」的已安装项`:"没有匹配所选来源的条目"}
                action={<Button variant="ghost" size="sm" onClick={() => {setQuery("");setSourceFilter("");}}>{sourceFilter?"清除筛选":"清除搜索"}</Button>} />
            ) : (
              <Empty
                title={kindFilter !== "all" ? `还没有安装${filterTabs.find((c) => c.key === kindFilter)?.label ?? "该类型"}` : "还没有安装任何扩展"}
                /* plan-693-2868（P4b）：微应用的空态不能说「去市场挑」——微应用的市场在左面板
                   「拓展」的「微应用」标签里（本地库 + 社区），措辞按那一处走。 */
                desc={kindFilter === "microapp"
                  ? "去「拓展 → 微应用」看看本机与社区，或者让 AI 帮你创建一个"
                  : "去市场挑几个，嗒嗒的口袋就更鼓了"}
                action={<Button variant="primary" size="sm" onClick={gotoMarket}>前往市场</Button>}
              />
            )}
          </div>
        )}
        {grouped.map(([label, list]) => (
          <div key={label} className="inst-group">
            <div className="inst-group-title">{label}</div>
            <div className="inst-list">
              {list.map((row) => (
                <div key={row.key} className="inst-row">
                  {/* plan-20261019-dsh-ui：只有图标与文字区域可点开详情，
                      行右侧留白不再响应点击（此前整行 role=button，空白处也会误开详情） */}
                  <div
                    className="inst-hit"
                    role="button"
                    tabIndex={0}
                    onClick={() => setDetail(row)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setDetail(row); }
                    }}
                  >
                    {/* plan-91-393：36px 图标瓦片按类型着色，市场图标优先 */}
                    <span className="inst-tile" data-kind={row.kind}>
                      {row.iconUrl
                        ? <InstIcon name={row.name} displayName={row.displayName} iconUrl={row.iconUrl} size={36} />
                        : KIND_META[row.kind].icon}
                    </span>
                    <div className="inst-main">
                      {/* plan-114-452：类型 / 来源标签并入名称行，说明恒占一行（缺省给占位）⇒ 所有行等高 */}
                      <div className="inst-name">
                        <span className="inst-name-text">{row.displayName}</span>
                        <span className="sb-badge accent">{KIND_META[row.kind].label}</span>
                        <span className="sb-badge">{SOURCE_LABEL[row.source] || row.source || "其他"}</span>
                      </div>
                      <div className={"inst-desc" + (row.description ? "" : " is-empty")}>{row.description || "暂无说明"}</div>
                    </div>
                  </div>
                  <div className="inst-actions">
                    {/* plan-91-393：次要操作悬停显现，固定槽位仅改透明度，避免布局抖动 */}
                    <span className="sb-hover-actions">
                      {row.kind === "connector" && row.name === "database" && (
                        <Tooltip title="配置">
                          <button className="ui-icon-btn size-xs" aria-label="配置"
                            onClick={() => void openConfig(row)}>
                            <IconSettings size={14} />
                          </button>
                        </Tooltip>
                      )}
                      {/* plan-external-microapps：进程在跑时给「停止进程」——它是这一行唯一
                          与进程生命周期相关的动作，未运行就不渲染（不留死按钮）。 */}
                      {row.external && row.running && (
                        <Tooltip title="停止进程（已在运行）">
                          <button className="ui-icon-btn size-xs" aria-label="停止进程"
                            disabled={busy === row.key}
                            onClick={() => void stopExternal(row)}>
                            <IconStop size={14} />
                          </button>
                        </Tooltip>
                      )}
                      <Tooltip title="查看详情">
                        <button className="ui-icon-btn size-xs" aria-label="查看详情" onClick={() => setDetail(row)}>
                          <IconInfo size={14} />
                        </button>
                      </Tooltip>
                      {/* plan-03054563-1：内置条目（source="builtin"，如数据库连接）与外置微应用均不提供移除/删除 */}
                      {!row.external && row.source !== "builtin" && (
                        <Tooltip title={row.kind === "plugin" ? "卸载" : row.kind === "microapp" ? "从微应用库移除" : "移除"}>
                          <button className="ui-icon-btn size-xs" aria-label="移除" disabled={busy!==null||loading} onClick={() => setDropTarget(row)}>
                            <IconTrash size={14} />
                          </button>
                        </Tooltip>
                      )}
                    </span>
                    {/* 开关统一走 ui/Switch（项目规则：开关不得自绘）。
                        plan-693-2868（P4b）：**微应用行不渲染 Switch**——它没有启停语义
                        （装上即可被 / 注入、被 microapp_call 调用），给一个拨不动的假开关
                        比不给更糟。外置微应用与内置行完全一致，同样不给开关。
                        右侧只留一个与开关同宽的占位，保证各行操作区宽度一致、
                        图标按钮不因缺一列而左右跳动。 */}
                    {row.kind === "microapp"
                      ? <span className="inst-switch-slot" aria-hidden />
                      : (
                        <Switch
                          checked={row.enabled}
                          onChange={() => requestToggle(row)}
                          disabled={busy!==null||loading}
                          aria-label={`${row.displayName} 启用状态`}
                        />
                      )}
                  </div>
                </div>
              ))}
            </div>
          </div>
        ))}
      </div>

      <InstalledDialogs source={fromInventory}/>
    </div>
  );
}
