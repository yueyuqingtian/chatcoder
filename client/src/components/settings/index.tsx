/** 工作台设置插件。同一张表为两壳、命令搜索、设置导航和 workbench.settings 提供路由。
 * 每个动态入口都是经编译的明确路径，不从插件清单或 URL 拼接模块路径。
 */
import { Suspense, useState, useSyncExternalStore, type ComponentType } from "react";
import { createDeferredClient } from "../../../../frontend/src/core/deferredClient";
import { installGroup } from "../../../../frontend/src/core/plugins";
import { useI18n } from "../../store/i18n";
import { ErrorBoundary } from "../ErrorBoundary";
import { SettingsGlyph, type SettingsGlyphKey } from "../iconkit/SettingsGlyphs";
import { Button, PageShell, PageTransition } from "../ui";

export type SettingsTab = SettingsGlyphKey;
export interface SettingsIndexItem {
  key: SettingsTab;
  label: string;
  group: "basic" | "agent" | "data";
  keywords: string;
  icon?: React.ReactNode;
}

export const NAV_GROUPS: Array<{ id: SettingsIndexItem["group"]; label: string }> = [
  { id: "basic", label: "基础设置" },
  { id: "agent", label: "Agent 能力" },
  { id: "data", label: "数据与统计" },
];

type SettingsMeta = Pick<SettingsIndexItem, "group" | "label" | "keywords"> & {
  width?: "standard" | "wide" | "xwide";
  selfHeader?: boolean;
  fill?: boolean;
};
type PageImport = () => Promise<{ default: ComponentType }>;
type SettingEntry = Readonly<SettingsMeta & { Comp: ComponentType }>;

function Waiting() {
  const { language } = useI18n();
  return <div className="settings-loading" role="status" aria-busy="true">
    {language === "en" ? "Loading settings…" : "正在加载设置…"}
  </div>;
}

/** 只在页面挂载时订阅。离开后迟到的模块只留在自己的缓存，不渲染、不保留用户草稿或触发业务读取。
 * 加载失败只影响当前页。手动切到兼容入口不改全局 URL，下次进页仍按用户选择的壳。
 */
function screen({ vue, legacy, ...meta }: SettingsMeta & { vue: PageImport; legacy: PageImport }): SettingEntry {
  const link = (load: PageImport) => createDeferredClient(async () => (await load()).default);
  const current = link(vue), classic = link(legacy);
  function Comp() {
    const { language } = useI18n();
    const en = language === "en";
    const [initialLegacy] = useState(() => new URLSearchParams(window.location.search).get("legacy") === "1");
    const [alternate, setAlternate] = useState(false);
    const [attempts, setAttempts] = useState(0);
    const fallback = initialLegacy !== alternate;
    const source = fallback ? classic : current;
    const state = useSyncExternalStore(source.subscribe, source.read, source.read);
    if (state.phase === "failed") {
      // Chromium 可能缓存本页内已失败的静态导入。每条入口只提供一次明确重试，不反复换 URL 或重载整窗。
      const bit = fallback ? 2 : 1;
      const retried = (attempts & bit) !== 0;
      return <div className="settings-load-problem" role="alert" data-settings-failed={fallback ? "legacy" : "vue"}>
        <span>{retried
          ? (en ? "Still unable to load this view. Other settings are available." : "重试后仍未加载此视图，其他设置页可继续使用。")
          : (en ? "Couldn't load this settings page." : "设置页加载失败。")}</span>
        {!retried && <Button size="sm" variant="secondary" onClick={() => {
          setAttempts(bits => bits | bit);
          source.retry();
        }}>{en ? "Retry" : "重试"}</Button>}
        {!alternate && <Button size="sm" variant="ghost" onClick={() => setAlternate(true)}>
          {fallback ? (en ? "Try the new view for this page" : "仅此页试用新版视图")
            : (en ? "Use the classic view for this page" : "仅此页用兼容视图")}
        </Button>}
      </div>;
    }
    if (state.phase !== "ready") return <Waiting />;
    const View = state.views;
    return <ErrorBoundary variant="panel"><View /></ErrorBoundary>;
  }
  return Object.freeze({ ...meta, Comp });
}

// 顺序直接沿用命令索引。图标、布局、索引和两套入口声明缺一项都会在类型检查时失败。
const PANELS: Record<SettingsTab, SettingEntry> = {
  general: screen({
    label: "常规", group: "basic", keywords: "语言 代理 终端 Shell 字体 搜索 todos reasoning 上下文 脱敏 零宽 关键词",
    vue: () => import("../../plugins/settings/General"),
    legacy: () => import("./GeneralPanel").then(m => ({ default: m.GeneralPanel })),
  }),
  appearance: screen({
    label: "外观", group: "basic", keywords: "主题 世界 毛玻璃 布局 全局字号 文字大小 字体 颜色 深度 对比度 侧栏 面板",
    vue: () => import("../../plugins/settings/Appearance"),
    legacy: () => import("./AppearancePanel").then(m => ({ default: m.AppearancePanel })),
  }),
  pets: screen({
    label: "宠物", group: "basic", keywords: "宠物 pet petdex 桌面 浮窗 任务 状态 徽标 胶囊",
    vue: () => import("../../plugins/settings/Pets"),
    legacy: () => import("./PetsPanel").then(m => ({ default: m.PetsPanel })),
  }),
  desktop: screen({
    label: "电脑操控", group: "agent", keywords: "电脑操控 computer use 桌面 鼠标 键盘 截图 uia 无障碍 操作路线 recipe",
    vue: () => import("../../plugins/settings/Desktop"),
    legacy: () => import("./DesktopPanel").then(m => ({ default: m.DesktopPanel })),
  }),
  models: screen({
    label: "模型设置", group: "basic", keywords: "供应商 模型 上下文 多模态 推理", fill: true, width: "wide",
    vue: () => import("../../plugins/settings/Models"),
    legacy: () => import("./ModelsPanel").then(m => ({ default: m.ModelsPanel })),
  }),
  memory: screen({
    label: "记忆", group: "agent", keywords: "记忆 召回 entries", fill: true,
    vue: () => import("../../plugins/settings/Memory"),
    legacy: () => import("./MemoryPanel").then(m => ({ default: m.MemoryPanel })),
  }),
  extensions: screen({
    label: "拓展", group: "agent", keywords: "插件 市场 skill 技能 技能仓库 git 导入 mcp 连接器 外部工具 slot", fill: true, width: "wide",
    vue: () => import("../../plugins/settings/Installed"),
    legacy: () => import("./InstalledPanel").then(m => ({ default: m.InstalledPanel })),
  }),
  subagents: screen({
    label: "智能体", group: "agent", keywords: "子代理 探索 执行 成员 模型 提示词 并发 操控", width: "wide",
    vue: () => import("../../plugins/settings/Subagents"),
    legacy: () => import("./SubagentsPanel").then(m => ({ default: m.SubagentsPanel })),
  }),
  workflows: screen({
    label: "工作流", group: "agent", keywords: "工作流 并发 上限 子代理 返工 预算 步骤 运行时",
    vue: () => import("../../plugins/settings/Workflows"),
    legacy: () => import("./WorkflowSettingsPanel").then(m => ({ default: m.WorkflowSettingsPanel })),
  }),
  collaboration: screen({
    label: "协作模式", group: "agent", keywords: "协作 多模型 codex antigravity agy 接力 并行 沙盒 权限 上下文",
    vue: () => import("../../plugins/settings/Collaboration"),
    legacy: () => import("./CollaborationSettingsPanel").then(m => ({ default: m.CollaborationSettingsPanel })),
  }),
  rules: screen({
    label: "AI 规则", group: "agent", keywords: "全局规则 项目规则 扫描 命令",
    vue: () => import("../../plugins/settings/Rules"),
    legacy: () => import("./RulesPanel").then(m => ({ default: m.RulesPanel })),
  }),
  hooks: screen({
    label: "钩子", group: "agent", keywords: "hook 事件 回调",
    vue: () => import("../../plugins/settings/Hooks"),
    legacy: () => import("./HooksPanel").then(m => ({ default: m.HooksPanel })),
  }),
  policy: screen({
    label: "执行策略", group: "agent", keywords: "命令 审批 allow deny ask", width: "wide",
    vue: () => import("../../plugins/settings/Policy"),
    legacy: () => import("./PolicyPanel").then(m => ({ default: m.PolicyPanel })),
  }),
  scheduled: screen({
    label: "自动化", group: "data", keywords: "cron 定时 自动化 任务",
    vue: () => import("../../plugins/settings/Schedule"),
    legacy: () => import("./ScheduledPanel").then(m => ({ default: m.ScheduledPanel })),
  }),
  usage: screen({
    label: "使用统计", group: "data", keywords: "token 用量 统计 context", width: "xwide",
    vue: () => import("../../plugins/settings/Usage"),
    legacy: () => import("./UsagePanel").then(m => ({ default: m.UsagePanel })),
  }),
  index: screen({
    label: "索引库", group: "data", keywords: "索引 符号 codegraph symbol 代码探索",
    vue: () => import("../../plugins/settings/Index"),
    legacy: () => import("./IndexLibraryPanel").then(m => ({ default: m.IndexLibraryPanel })),
  }),
  worktrees: screen({
    label: "工作树", group: "data", keywords: "worktree 工作树 分支 隔离 合并 git",
    vue: () => import("../../plugins/settings/Worktrees"),
    legacy: () => import("./WorktreesPanel").then(m => ({ default: m.WorktreesPanel })),
  }),
  diagnostics: screen({
    label: "诊断", group: "data", keywords: "健康检查 系统状态 checkpoint",
    vue: () => import("../../plugins/settings/Diagnostics"),
    legacy: () => import("./DiagnosticsPanel").then(m => ({ default: m.DiagnosticsPanel })),
  }),
  archive: screen({
    label: "归档恢复", group: "data", keywords: "归档 恢复 已删除 archived restore",
    vue: () => import("../../plugins/settings/Archive"),
    legacy: () => import("./ArchivedPanel").then(m => ({ default: m.ArchivedPanel })),
  }),
  about: screen({
    label: "关于", group: "basic", keywords: "版本 信息",
    vue: () => import("../../plugins/settings/About"),
    legacy: () => import("./ClassicAbout").then(m => ({ default: m.ClassicAbout })),
  }),
  playground: screen({
    label: "嗒嗒乐园", group: "data", keywords: "游乐场 小游戏 嗒嗒 彩蛋 playground", width: "wide",
    vue: () => import("../../plugins/settings/Playground"),
    legacy: () => import("./PlaygroundPanel").then(m => ({ default: m.PlaygroundPanel })),
  }),
};

export const SETTINGS_INDEX: SettingsIndexItem[] = (Object.keys(PANELS) as SettingsTab[]).map(key => {
  const { label, group, keywords } = PANELS[key];
  return { key, label, group, keywords, icon: <SettingsGlyph name={key} /> };
});

const settingsPlugins = installGroup("workbench.settings", PANELS);
if (import.meta.hot) import.meta.hot.dispose(settingsPlugins.dispose);
function Panel({ tab }: { tab: SettingsTab }) {
  useSyncExternalStore(settingsPlugins.subscribe, settingsPlugins.version);
  const { t, language } = useI18n();
  const meta = settingsPlugins.get(tab);
  if (!meta) return <div role="alert" className="settings-load-problem">
    {language === "en" ? "This settings page is unavailable." : "此设置页当前不可用，请选择其他设置。"}
  </div>;
  const { Comp, width = "standard", selfHeader = false, fill = false } = meta;
  // 副标题仅在该 tab 确有文案时渲染（缺省不占位，保证卡片区起点恒定）
  // S18：selfHeader 的 tab（模型页）由内容组件自渲染标题区，外层整体不渲染标题。
  const subtitle = selfHeader ? "" : t(`settings.ps.${tab}`);
  // plan-282-1421（第3项）：tab 切换过渡——只动 transform/opacity；
  // 外层滚动容器（PageShell 的 .ui-page）不随 tab 重建，滚动位置与宽度均不跳变。
  return (
    <PageTransition id={tab} direction="left">
      <PageShell
        icon={selfHeader ? undefined : <SettingsGlyph name={tab} size={24} />}
        title={selfHeader ? undefined : t(`settings.pt.${tab}`)}
        subtitle={subtitle || undefined}
        width={width}
        fill={fill}
      >
        <Comp />
      </PageShell>
    </PageTransition>
  );
}

/** 外层滚动区和页头由 PageShell 统一管理；已就绪的内层组件仍可使用各自的 Suspense。 */
export function SettingsContent({ tab }: { tab: SettingsTab }) {
  return <Suspense fallback={<Waiting />}><Panel tab={tab} /></Suspense>;
}
