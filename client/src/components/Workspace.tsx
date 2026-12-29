/** 工作区（v19）：ws-header + 聊天面板 + 导航页。
 * RightPanel 由 App.tsx 三栏骨架渲染，不再内嵌于此。
 * v19: 空态首页输入框与消息页输入框共用 ComposerCore（插件 slot: composer/empty-state）。
 * plan-20261009-ui U2：空态首页重做——
 *   主题「在对话中即可完成编码」：对话邮票（灰度静置→聚焦变彩色 + 随指针摆动的幽默浮签，点击换一枚）
 *   → 主副标语 → 用量热力图卡片（与输入框同宽）→ 输入框固定在底部（与会话态同位置，发送后不跳位）；输入框左下为工作区。
 */
import type { NavKey } from "./Sidebar";
import { useMemo, lazy, Suspense } from "react";
import { createSurfaces } from "../plugins/surfaces";
import { ChatPanel } from "./ChatPanel";
import { WorkflowConfirmHost } from "./workflow/WorkflowConfirm";
const ScheduledPage = lazy(() => new URLSearchParams(window.location.search).get("legacy") === "1"
  ? import("./NavPages").then(m => ({default:m.ScheduledPage}))
  : import("../plugins/settings/Schedule").then(m => ({default:m.AutomationPage})));
import { ErrorBoundary } from "./ErrorBoundary";
const MarketPanel=lazy(()=>new URLSearchParams(window.location.search).get("legacy")==="1"
  ? import("./settings/MarketPanel").then(m=>({default:m.MarketPanel}))
  : import("../plugins/MarketPort").then(m=>({default:m.MarketPage})));
import { useChatStore } from "../store/chat";
import { useI18n } from "../store/i18n";
import { ComposerCore } from "./chat/ComposerCore";
import { WorkspaceChip } from "./composer/WorkspaceChip";
import { PluginSlot } from "../plugins/registry";
import { PageTransition } from "./ui";
import { BadgeHero } from "./home/BadgeHero";
import { UsageCard } from "./home/UsageCard";
import { HomeTexture } from "./home/HomeTexture";

const pages = createSurfaces("workbench.pages", {
  scheduled: ScheduledPage, skills: MarketPanel, session: ChatPanel, workflowConfirm: WorkflowConfirmHost,
});
if (import.meta.hot) import.meta.hot.dispose(pages.dispose);

export function Workspace({ nav, onSessionStart }: {
  nav: NavKey | null;
  onSessionStart?: () => void;
}) {
  const Page = pages.useSurfaces();
  const currentSessionId = useChatStore((s) => s.currentSessionId);

  if (nav && nav !== "chat") {
    return (
      <main className="workspace">
        {/* plan-282-1421（第3项）：导航页切换过渡（id=nav 变化即播放一次入场） */}
        <PageTransition id={nav} className="ws-body ws-navpage is-fill">
          {nav === "scheduled" && <Suspense fallback={<div role="status">正在加载自动化…</div>}><Page.scheduled /></Suspense>}
          {/* plan-41-198：左面板「拓展」= 市场视图（浏览与安装）；设置页「扩展管理」只展示
              已安装内容。MarketPanel 自带头部与内容滚动区，容器加 is-fill 让外层不再滚动
              （滚动发生在其内部 .market-scroll），实现「头部固定 + 内容滑动」。 */}
          {nav === "skills" && <ErrorBoundary variant="panel">
            <Suspense fallback={<div role="status">正在加载拓展…</div>}><Page.skills /></Suspense>
          </ErrorBoundary>}
        </PageTransition>
      </main>
    );
  }

  if (!currentSessionId) {
    return (
      <main className="workspace workspace-empty">
        <HomeTexture />
        {/* plan-353-1738 M3（S9）：空态 ⇄ 会话态此前是裸 div 瞬切（外层 id 也不变）。
            这里包一层 PageTransition，让「新建会话 / 退出会话」也有与其它切换一致的入场。
            fill=false：保持原 .ws-body 的盒模型（flex:1 撑满，不引入 height:100%）。 */}
        <PageTransition id="workspace-empty" direction="none" fill={false} className="ws-body ws-empty">
          <PluginSlot slot="empty-state" onStarted={() => onSessionStart?.()} />
        </PageTransition>
      </main>
    );
  }

  return (
    <main className="workspace workspace-session">
      {/* plan-282-1421（第3项）：会话切换过渡（id=sessionId） */}
      <PageTransition id={currentSessionId ?? 0} direction="none" className="ws-body">
        <Page.session />
      </PageTransition>
      {/* 工作流确认弹层：会话期间只挂载这一处，卡片、胶囊与右侧面板共用同一份确认状态 */}
      <Page.workflowConfirm />
    </main>
  );
}

/** 空态首页（plan-20261009-ui U2） */
export function EmptyState({ onStarted }: { onStarted?: () => void }) {
  const { t } = useI18n();
  const projects = useChatStore((s) => s.projects);
  const currentProjectId = useChatStore((s) => s.currentProjectId);
  const activeProjects = useMemo(() => projects.filter((p) => !p.archived), [projects]);
  return (
    <div className="empty-state es-home">
      <div className="es-hero">
        <div className="es-hero-inner mo-stagger">
          <div className="es-welcome">
            <div className="es-headline">
              <h1 className="es-title">{t("workspace.tagline")}</h1>
              {/* plan-114-449：当前工作目录跟随标题，点文字即可搜索 / 切换 / 新建（与输入框下的 chip 共用列表） */}
              <div className="es-sub es-sub-ws">
                <span>当前项目</span>
                <WorkspaceChip
                  variant="inline"
                  projects={activeProjects}
                  currentId={currentProjectId ?? null}
                  locked={false}
                  onSelect={(id) => useChatStore.setState({ currentProjectId: id })}
                />
              </div>
            </div>
            <BadgeHero />
          </div>
          <UsageCard />
        </div>
      </div>
      <div className="es-composer">
        <ComposerCore variant="home" onStarted={onStarted} />
      </div>
    </div>
  );
}
