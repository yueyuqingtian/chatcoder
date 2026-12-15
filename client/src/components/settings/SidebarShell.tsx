/** v19: 侧栏共用壳——外部会话侧栏与设置页侧栏共用同一容器/头部/列表样式，
 * 宽度统一由 App 的 leftPanelWidth + ResizeHandle 控制，顶部与主布局连续（不再 overlay 割裂）。
 */
import { useLayoutEffect, useRef, type ReactNode } from "react";
import { IconArrowLeft } from "../icons";
import { NAV_GROUPS, SETTINGS_INDEX, type SettingsTab } from "./index";
import { useI18n } from "../../store/i18n";
import { Button, Tooltip } from "../ui";

export function SidebarShell({ collapsed, children, footer }: {
  collapsed: boolean;
  children: ReactNode;
  footer?: ReactNode;
}) {
  return (
    <nav className={`sidebar sb settings-sidebar${collapsed ? " collapsed" : ""}`}>
      {children}
      {footer}
    </nav>
  );
}

/** 设置页左侧导航（复用侧栏壳；顶部首项「返回工作区」） */
export function SettingsSidebar({ tab, onTab, onBack, collapsed = false }: {
  tab: SettingsTab;
  onTab: (t: SettingsTab) => void;
  onBack: () => void;
  collapsed?: boolean;
}) {
  const { t } = useI18n();
  const list = useRef<HTMLDivElement>(null);
  // plan-20261213-pages：搜索跳转到末尾页面、缩小窗口或恢复侧栏后，仍可直接辨认当前项。
  useLayoutEffect(() => {
    const nav = list.current;
    if (!nav || collapsed) return;
    const reveal = () => nav.querySelector('[aria-current="page"]')?.scrollIntoView({ block: "nearest" });
    reveal();
    const observer = new ResizeObserver(reveal);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [tab, collapsed]);
  // plan-31-151 S3：设置侧栏头部拖拽/双击改由系统 -webkit-app-region:drag 处理（见 global.css）。
  return (
    <SidebarShell collapsed={collapsed}>
      {/* plan-128-518：头部只是占位——logo / 折叠 / 前进后退由全局的 WindowNavCluster 悬浮在此；折叠不再卸载内容，由面板收窄裁切 */}
      <div className="sb-head" aria-hidden />
      {/* plan-20261213-1：浏览列表末尾时仍能直接返回工作区。 */}
      <div className="settings-return">
        <Tooltip content={t("titlebar.back")}>
          <Button size="lg" variant="ghost" className="sb-back-item" onClick={onBack} type="button">
            <span className="sb-back-icon"><IconArrowLeft size={16} /></span>
            <span>{t("titlebar.back")}</span>
          </Button>
        </Tooltip>
      </div>
      <div className="sb-list" ref={list} onKeyDown={(e) => {
        if (e.altKey || e.ctrlKey || e.metaKey || e.shiftKey || e.nativeEvent.isComposing) return;
        if (!["Home", "End", "ArrowUp", "ArrowDown"].includes(e.key)) return;
        const items = Array.from(e.currentTarget.querySelectorAll<HTMLButtonElement>("button.sb-nav-item"));
        const index = items.indexOf(e.target as HTMLButtonElement);
        if (index < 0) return;
        e.preventDefault();
        const next = e.key === "Home" ? 0 : e.key === "End" ? items.length - 1
          : (index + (e.key === "ArrowDown" ? 1 : -1) + items.length) % items.length;
        items[next].focus();
      }}>
        {NAV_GROUPS.map((g) => (
          <div key={g.id} className="sb-section-group">
            <div className="sb-section-label">{t(`settingsGroup.${g.id}`)}</div>
            {SETTINGS_INDEX.filter((it) => it.group === g.id).map((it) => (
              <Button
                type="button" variant="ghost" size="lg" block
                key={it.key}
                className={`sb-nav-item${tab === it.key ? " active" : ""}`}
                onClick={() => onTab(it.key)}
                aria-current={tab === it.key ? "page" : undefined}
              >
                <span className="sb-nav-icon">{it.icon}</span>
                <span className="sb-nav-label">{t(`settings.tab.${it.key}`)}</span>
              </Button>
            ))}
          </div>
        ))}
      </div>
    </SidebarShell>
  );
}
