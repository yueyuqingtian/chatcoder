/** plan-20261216：桌面原生协议只留在兼容层。主根、主题、几何和首用状态由 Vue 管理。 */
import { useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { Bridge, Frame, Target } from "../../../frontend/src/core/host";
import { installGroup } from "../../../frontend/src/core/plugins";
import { slots } from "../../../frontend/src/core/slots";
import { useActivePlugin } from "./registry";
import { attachHomeHistory } from "./HomeHistory";
import { buildCatalog, type SettingsRoute } from "./SettingsCatalog";
import { useChatStore } from "../store/chat";
import { useI18n } from "../store/i18n";
import { openProjectDialog } from "../store/projectDialog";
import { isUsableModel } from "../utils/modelAvailability";
import { ComposerCore } from "../components/chat/ComposerCore";
import { WorkspaceChip } from "../components/composer/WorkspaceChip";
import { BadgeHero } from "../components/home/BadgeHero";
import { UsageCard } from "../components/home/UsageCard";
import { HomeTexture } from "../components/home/HomeTexture";
import { ErrorBoundary } from "../components/ErrorBoundary";

function Projects() {
  const projects = useChatStore(s => s.projects);
  const selected = useChatStore(s => s.currentProjectId);
  const active = useMemo(() => projects.filter(p => !p.archived), [projects]);
  return <WorkspaceChip variant="inline" projects={active} currentId={selected ?? null} locked={false}
    onSelect={id => useChatStore.setState({ currentProjectId: id })} />;
}

type Inputs = {
  bridge: Bridge;
  pageKey: string;
  settings: SettingsRoute | null;
  frame: Omit<Frame, "pageKey" | "settings" | "hasModel" | "hasProject" | "hasHistory" | "selectProject" | "greeting">;
  regions: Partial<Record<Target, ReactNode>>;
  left: RefObject<HTMLDivElement>; right: RefObject<HTMLDivElement>;
  onStarted(): void;
};
type Port = (p: Inputs) => ReactNode;
const region = (key: Target): Port => input => input.regions[key] ?? null;
const ports = installGroup("workbench.regions", {
  overlay: region("overlay"), left: region("left"), right: region("right"),
  leftGrip: region("leftGrip"), rightGrip: region("rightGrip"),
  header: region("header"), main: region("main"), mini: region("mini"), windows: region("windows"),
  badge: () => <BadgeHero />, usage: () => <UsageCard />, texture: () => <HomeTexture />,
  workspace: () => <Projects />, composer: (p: Inputs) => <ComposerCore variant="home" onStarted={p.onStarted} />,
});
if (import.meta.hot) import.meta.hot.dispose(ports.dispose);

const watchSettings = (fn: () => void) => slots.subscribeTo("workbench.settings-navigation", fn);
const watchHome = (fn: () => void) => slots.subscribeTo("workbench.home", fn);
const homeTargets = new Set<Target>(["badge", "usage", "texture", "workspace", "composer"]);

export function WorkbenchPorts(props: Inputs) {
  const { bridge, frame, left, right } = props;
  const mounted = useSyncExternalStore(bridge.subscribe, bridge.snapshot);
  useSyncExternalStore(ports.subscribe, ports.version);
  const hasModel = useChatStore(s => s.models.some(isUsableModel));
  const hasProject = useChatStore(s => s.projects.some(p => !p.archived && p.id === s.currentProjectId));
  const hasHistory = useChatStore(s => s.sessions.length !== 0);
  const { t, language } = useI18n();
  const settingsChoice = useActivePlugin("settings-sidebar");
  const homeChoice = useActivePlugin("empty-state");
  useSyncExternalStore(watchSettings, () => slots.version("workbench.settings-navigation"));
  useSyncExternalStore(watchHome, () => slots.version("workbench.home"));
  const nativeSettings = props.settings && settingsChoice?.id === "builtin.settings-sidebar" &&
    slots.component("workbench.settings-navigation") ? props.settings : null;
  const home = frame.home && homeChoice?.id === "builtin.empty-state" && !!slots.component("workbench.home");
  const greeting = t("workspace.tagline");
  useLayoutEffect(() => attachHomeHistory(bridge), [bridge]);
  useLayoutEffect(() => {
    bridge.publish({ ...frame, pageKey: props.pageKey, home, settings: nativeSettings ? buildCatalog(nativeSettings, t, language === "en") : null,
      greeting, hasModel, hasProject, hasHistory, selectProject: () => openProjectDialog() });
  }, [bridge, frame, props.pageKey, home, greeting, hasModel, hasProject, hasHistory, nativeSettings, language]);
  // 拖动分隔条时，两个引用都必须指向面板本身，不能指向门户占位符。
  useLayoutEffect(() => {
    const refs = [left, right] as { current: HTMLDivElement | null }[];
    refs[0].current = mounted.left ?? null;
    refs[1].current = mounted.right ?? null;
    return () => { for (const r of refs) r.current = null; };
  }, [mounted.left, mounted.right, left, right]);
  return <>{(Object.keys(mounted) as Target[]).map(key => {
    // plan-20261216-qa-onboarding：Vue 在下一微任务才发布新挂载点。用与 publish 同一帧的
    // 首页选择屏蔽旧挂载点，避免返回时先创建一份旧编辑器、活动图和权限读取。卸载后仍走 main。
    if (home ? key === "main" : homeTargets.has(key)) return null;
    const node = mounted[key];
    const entry = ports.get(key);
    if (!node || !entry || (nativeSettings && key === "left")) return null;
    return createPortal(<ErrorBoundary variant="panel" resetKey={key === "main" ? props.pageKey : key}>{entry(props)}</ErrorBoundary>, node, key);
  })}</>;
}
