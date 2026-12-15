/** 窗口左上角导航控件组（plan-128-518）：logo + 折叠侧栏 + 前进 / 后退。
 *
 *  为什么提成全局固定层：此前展开态这组控件在左栏的 .sb-head 里，折叠态却换成标题栏里的另一份 DOM——
 *  折叠瞬间是「卸载一套、挂载另一套」，两套尺寸与间距还不一致，所以 logo 与相邻图标会跳变。
 *  现在只有这一份，绝对定位钉在窗口左上角：折叠 / 展开 / 设置页 / 页面态位置恒定、永不卸载，
 *  折叠时只有左栏背景与中间面板向左移动（分隔线随折叠隐藏）。 */
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import type { CSSProperties } from "react";
import { useChatStore } from "../store/chat";
import { useI18n } from "../store/i18n";
import { AppLogo } from "./AppLogo";
import { Button, Tooltip } from "./ui";
import { IconCheck, IconChevronDown, IconChevronLeft, IconChevronRight, IconMessageSquare, IconPanelLeft, IconUsers } from "./icons";
import { useBot } from "./collaboration/store";

/** plan-565-2323 G13：按钮级内联 no-drag，与 WindowControls 的 NO_DRAG 同款加固。
 *  不依赖父级 no-drag 的继承链——Electron 的系统拖拽 hit-test 在部分环境下会把继承来的
 *  no-drag 当成可拖区域，表现为「悬停有反应、点击被当成拖窗口」（见 global.css 的 .nav-cluster 范式注释）。 */
const NO_DRAG = { WebkitAppRegion: "no-drag" } as CSSProperties;

export function WindowNavCluster({ collapsed, onToggle, onSessionFocus, onMode }: {
  onMode: (enabled: boolean) => void;
  collapsed: boolean;
  onToggle: () => void;
  onSessionFocus: () => void;
}) {
  const { t, language } = useI18n();
  const en = language === "en";
  const switchLabel = en ? "Switch work mode" : "切换工作模式";
  const modes = [
    { value: "regular", title: en ? "Chat" : "常规", hint: en ? "Subagents" : "模型与子代理", Icon: IconMessageSquare },
    { value: "collaboration", title: en ? "Team" : "协作", hint: en ? "Multi-agent" : "多端单聊或接力", Icon: IconUsers },
  ];
  const sessionHist = useChatStore((s) => s.sessionHist);
  const sessionHistIdx = useChatStore((s) => s.sessionHistIdx);
  const histGo = useChatStore((s) => s.histGo);
  const bot = useBot(s => s.enabled);
  const current = bot ? modes[1] : modes[0];
  const index = useBot(s => s.index);
  const count = useBot(s => s.history.length);
  const canBack = bot ? index > 0 : sessionHistIdx > 0;
  const canForward = bot ? index < count - 1 : sessionHistIdx >= 0 && sessionHistIdx < sessionHist.length - 1;
  const move = (dir: -1 | 1) => {
    if (bot) useBot.getState().step(dir);
    else histGo(dir);
    onSessionFocus();
  };
  const toggleLabel = collapsed ? t("sidebar.expand_tip") : t("sidebar.collapse_tip");

  return (
    <div className="nav-cluster">
      {/* plan-20261213-pages：单选语义区分「当前模式」和「键盘所在项」，重复点选不重置工作区。 */}
      <DropdownMenu.Root>
        <DropdownMenu.Trigger asChild>
          <Button size="md" style={NO_DRAG} aria-label={switchLabel} aria-description={current.title}>
            <AppLogo size={20} /><strong>{current.title}</strong><IconChevronDown size={12} />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Portal>
          <DropdownMenu.Content className="ui-menu-content mode-switch-menu" aria-label={switchLabel}
            align="start" sideOffset={6} collisionPadding={8}>
            <DropdownMenu.RadioGroup value={current.value}
              onValueChange={(value) => { if (value !== current.value) onMode(value === "collaboration"); }}>
              {modes.map(({ value, title, hint, Icon }) => (
                <DropdownMenu.RadioItem key={value} value={value} textValue={title} className="ui-menu-item mode-switch-option">
                  <Icon size={16} />
                  <span className="mode-switch-copy"><strong>{title}</strong><small>{hint}</small></span>
                  <span className="mode-switch-check"><DropdownMenu.ItemIndicator><IconCheck size={15} /></DropdownMenu.ItemIndicator></span>
                </DropdownMenu.RadioItem>
              ))}
            </DropdownMenu.RadioGroup>
          </DropdownMenu.Content>
        </DropdownMenu.Portal>
      </DropdownMenu.Root>
      <Tooltip content={toggleLabel} side="bottom">
        <button type="button" className="sb-nav-arrow" style={NO_DRAG} aria-label={toggleLabel} aria-expanded={!collapsed} onClick={onToggle}>
          <IconPanelLeft size={16} open={!collapsed} />
        </button>
      </Tooltip>
      <Tooltip content={t("sidebar.history_back")} side="bottom">
        <button type="button" className="sb-nav-arrow" style={NO_DRAG} aria-label={t("sidebar.history_back")} disabled={!canBack} onClick={() => move(-1)}>
          <IconChevronLeft size={16} />
        </button>
      </Tooltip>
      <Tooltip content={t("sidebar.history_forward")} side="bottom">
        <button type="button" className="sb-nav-arrow" style={NO_DRAG} aria-label={t("sidebar.history_forward")} disabled={!canForward} onClick={() => move(1)}>
          <IconChevronRight size={16} />
        </button>
      </Tooltip>
    </div>
  );
}
