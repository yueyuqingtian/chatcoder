import type { SessionOut } from "../api/client";
import { useUpdaterStore } from "../store/updater";
import { useI18n } from "../store/i18n";
import { Tooltip } from "./ui";
import { IconRefresh, IconArrowDown, IconSpinner } from "./icons";

export type NavKey = "chat" | "scheduled" | "skills" | "mcp" | "settings";

interface SidebarProps {
  nativeNavigation?: boolean;
  active: NavKey | null;
  onChange: (key: NavKey) => void;
  onSessionFocus: () => void;
  /** 兼容插件槽位契约：侧栏渲染不再依赖折叠态（见组件注释） */
  collapsed?: boolean;
  onToggleCollapse?: () => void;
}

const STORAGE_KEY_COLLAPSED_PROJECTS = "chatcoder:collapsed-projects";

/** plan-387-1825 E1：项目下会话列表的分批展开步长与「一次全开」阈值。
 *  语义：首次显示 5 条，每次点「显示更多」+5；已显示达到 10 条后，
 *  按钮文案变为「展开全部（剩余 N 项）」，点击一次全部展开。 */
/** 会话条目上的工作流标记（aria-label 与样式共用同一状态名） */
const WORKFLOW_STATE_LABEL: Record<string, string> = {
  attention: "工作流等待你的决定",
  paused: "工作流已暂停",
  running: "工作流进行中",
  draft: "工作流待确认",
};

const SESSION_PAGE_STEP = 5;

const SESSION_EXPAND_ALL_THRESHOLD = 10;

/** 更新入口：主进程发现新版本时在设置按钮右侧出现（plan-405-1900）。
 * 三态共用同一个固定宽度胶囊槽位——可更新（点击下载）/ 下载中（胶囊底色即进度）/ 已就绪（点击重启），
 * 状态切换只换内容不换尺寸，避免此前「描边圆钮 → 绿色进度胶囊 → 重启按钮」来回跳动。
 * 悬停不再弹出整篇更新说明（遮挡内容、聚焦即弹），只用 Tooltip 一句话说明；完整内容在「设置 › 关于」。 */
function UpdateBadge() {
  const { t } = useI18n();
  const status = useUpdaterStore((s) => s.status);
  const downloadUpdate = useUpdaterStore((s) => s.downloadUpdate);
  const installUpdate = useUpdaterStore((s) => s.installUpdate);
  if (status.state !== "available" && status.state !== "downloading" && status.state !== "downloaded") return null;

  const version = status.version ?? "";
  if (status.state === "downloading") {
    const percent = Math.max(0, Math.min(100, Math.round(status.percent ?? 0)));
    // plan-20261021-usage-update：点击后立刻是「连接中」（带转圈），有数据后才是百分比；
    // 断网 / 抖动 / 校验各有自己的一句话，全部落在同一个固定宽度胶囊里，切换不改尺寸
    const phase = status.phase ?? "downloading";
    const label =
      phase === "connecting" ? t("sidebar.update_connecting")
      : phase === "waiting" ? t("sidebar.update_waiting")
      : phase === "retrying" ? t("sidebar.update_retrying")
      : phase === "verifying" ? t("sidebar.update_verifying")
      : `${percent}%`;
    const tip =
      phase === "connecting" ? t("sidebar.update_connecting_tip")
      : phase === "waiting" ? t("sidebar.update_waiting_tip")
      : phase === "retrying" ? t("sidebar.update_retrying_tip")
      : phase === "verifying" ? t("sidebar.update_verifying_tip")
      : t("sidebar.downloading_update", { percent });
    return (
      <Tooltip content={tip} side="top">
        <span
          className="sb-upd is-downloading"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={phase === "connecting" ? undefined : percent}
          aria-label={tip}
          style={{ ["--p" as string]: `${percent}%` }}
        >
          {phase === "connecting" && <IconSpinner size={12} />}
          <span className="sb-upd-label">{label}</span>
        </span>
      </Tooltip>
    );
  }
  const ready = status.state === "downloaded";
  const tip = ready ? t("sidebar.restart_update_tip", { version }) : t("sidebar.download_update_tip", { version });
  return (
    <Tooltip content={tip} side="top">
      <button
        type="button"
        className={"sb-upd " + (ready ? "is-ready" : "is-available")}
        aria-label={tip}
        onClick={() => { void (ready ? installUpdate() : downloadUpdate()); }}
      >
        {ready ? <IconRefresh size={13} /> : <IconArrowDown size={13} />}
        <span className="sb-upd-label">{ready ? t("sidebar.restart") : t("sidebar.update")}</span>
      </button>
    </Tooltip>
  );
}

function loadCollapsedProjects(): Record<number, boolean> {
  try {
    const raw = localStorage.getItem(STORAGE_KEY_COLLAPSED_PROJECTS);
    if (!raw) return {};
    return JSON.parse(raw);
  } catch {
    return {};
  }
}

function saveCollapsedProjects(val: Record<number, boolean>) {
  try {
    localStorage.setItem(STORAGE_KEY_COLLAPSED_PROJECTS, JSON.stringify(val));
  } catch { /* ignore */ }
}

/** 会话是否执行中：服务端的轮次 / 工作流标记，或本地得知的后台工作流在跑（工作流在跑时轮次可能已结束） */
/** plan-156-620：左栏子会话折叠状态的本地存储键 */
const SUBS_COLLAPSED_KEY = "chatcoder:sidebar-subs-collapsed";

function sessionBusy(s: SessionOut, busyIds: ReadonlySet<number>): boolean {
  return !!s.has_running || !!s.workflow_running || busyIds.has(s.id);
}

function shortPath(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/\/$/, "");
  const parts = clean.split("/");
  return parts[parts.length - 1] || clean;
}

export {
    SESSION_EXPAND_ALL_THRESHOLD, SESSION_PAGE_STEP, SUBS_COLLAPSED_KEY, UpdateBadge, WORKFLOW_STATE_LABEL,
    loadCollapsedProjects, saveCollapsedProjects, sessionBusy, shortPath,
  };
export type { SidebarProps };
