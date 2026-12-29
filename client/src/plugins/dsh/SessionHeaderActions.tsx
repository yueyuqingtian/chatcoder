/** plan-20261216：绑定原会话的更多菜单。宿主只向受审标题动作交付 SessionId 与只读快照；
 * 宽屏和紧凑屏共用原有弹层、方向键、焦点恢复与会话切换。 */
import { useLayoutEffect, useMemo, useSyncExternalStore, type ComponentType } from "react";
import {
  CONVERSATION_MODULE, SESSION_MODULE, HEADER_ACTIONS, HEADER_UTILITIES, createHeaderOutlet, type HeaderSlot,
  type HeaderProps, type HeaderSnapshot, type ApprovedHeaderAction,
} from "../../../../frontend/src/core/sessionActions";
import { useChatStore } from "../../store/chat";
import { useUiStore } from "../../store/ui";
import { useI18n } from "../../store/i18n";
import { usePanelStore } from "../../store/panel";
import { IconButton } from "../../components/ui/IconButton";
import { IconBookOpen, IconTerminal } from "../../components/icons";
import { useCanRead } from "../ReaderSwitch";

function ReadingIndex({ useSession, sessionId }: HeaderProps) {
  const canRead = useCanRead();
  const en = useUiStore(s => s.language === "en");
  const running = useSession(state => state.running);
  if (!canRead) return null;
  function toggle() {
    if (String(useChatStore.getState().currentSessionId) !== sessionId) return;
    window.dispatchEvent(new CustomEvent("chatcoder:read-session"));
  }
  return <button type="button" role="menuitem" tabIndex={-1} className="context-menu-item"
    data-session-action="reader" data-session-id={sessionId}
    aria-description={running ? (en ? "The index updates as messages arrive." : "索引会随消息更新。") : undefined}
    onClick={toggle}>
    <IconBookOpen size={13} /> {en ? "Toggle reading index" : "切换阅读索引"}
  </button>;
}

const reader: ApprovedHeaderAction<ComponentType<HeaderProps>> = {
  id: "chatcoder.read-session",
  manifest: {
    name: "@chatcoder/read-session", exports: { "./client": "./client.js" },
    dsh: { client: { platform: "web", inject: [CONVERSATION_MODULE, SESSION_MODULE] } },
  },
  factory: () => ({
    inject: ["slots"],
    apply(ctx) {
      ctx.slots.inject(HEADER_ACTIONS, () =>
        ctx.slots.register({ name: HEADER_ACTIONS, id: "chatcoder.read-session", order: 100 }, ReadingIndex));
    },
  }),
};

function TerminalTab({ sessionId }: Pick<HeaderProps,"sessionId">) {
  const { t } = useI18n();
  return <IconButton className="titlebar-btn" icon={<IconTerminal size={16} />}
    title={t("titlebar.terminal_btn")} data-session-utility="terminal" data-session-id={sessionId}
    onClick={() => {
      if (String(useChatStore.getState().currentSessionId) !== sessionId) return;
      usePanelStore.getState().openNewTab("terminal");
    }} />;
}

const terminal: ApprovedHeaderAction<ComponentType<HeaderProps>> = {
  id: "chatcoder.terminal-tab", slot: HEADER_UTILITIES,
  manifest: {
    name: "@chatcoder/terminal-tab", exports: { "./client": "./client.js" },
    dsh: { client: { platform: "web", inject: [CONVERSATION_MODULE, SESSION_MODULE] } },
  },
  factory: () => ({
    inject: ["slots"],
    apply(ctx) {
      ctx.slots.inject(HEADER_UTILITIES, () =>
        ctx.slots.register({ name: HEADER_UTILITIES, id: "chatcoder.terminal-tab", order: 100 }, TerminalTab));
    },
  }),
};

const outlet = createHeaderOutlet(useChatStore.getState, [reader, terminal]);
if (import.meta.hot) import.meta.hot.dispose(outlet.dispose);

function watchSession(refresh: () => void) {
  // 高速文本或工具增量不属于此会话快照；不触发每个菜单项重读 selector。
  return useChatStore.subscribe((next, prev) => {
    if (next.currentSessionId !== prev.currentSessionId || next.isRunning !== prev.isRunning) refresh();
  });
}

function useBoundHeader(sid: number, slot: HeaderSlot) {
  const lease = useMemo(() => {
    const binding = outlet.bind(sid);
    let mounted = false;
    // 开发模式可能在同一提交内重挂 effect。最后一次清理才释放，不向下一会话转借。
    const retain = () => {
      mounted = true;
      return () => {
        mounted = false;
        queueMicrotask(() => { if (!mounted) binding?.close(); });
      };
    };
    return { binding, retain };
  }, [sid]);
  useLayoutEffect(lease.retain, [lease]);
  const source = useMemo(() => ({
    subscribe: (fn: () => void) => outlet.subscribe(fn, slot),
    version: () => outlet.version(slot),
  }), [slot]);
  useSyncExternalStore(source.subscribe, source.version, source.version);
  return lease.binding;
}

export function SessionHeaderActions({ sid, slot = HEADER_ACTIONS }: { sid: number; slot?: HeaderSlot }) {
  const binding = useBoundHeader(sid, slot);
  const props = useMemo<HeaderProps | null>(() => binding && ({
    sessionId: binding.sessionId,
    useSession<T>(selector: (snapshot: HeaderSnapshot) => T) {
      const snapshot = useSyncExternalStore(watchSession, binding.read, binding.read);
      return selector(snapshot);
    },
  }), [binding]);
  if (!props || !binding?.current()) return null;
  return <>{binding.entries(slot).map(({id, view: Action}) => <Action key={id} {...props} />)}</>;
}

const native = typeof location !== "undefined" && new URLSearchParams(location.search).get("legacy") !== "1";

// 非会话场景和显式回退壳保持旧入口；静态插槽不可从运行中的插件目录增加。
export function SessionHeaderUtilities({ sid }: { sid: number | null }) {
  const { t } = useI18n();
  if (native && sid != null && sid > 0)
    return <SessionHeaderActions key={sid} sid={sid} slot={HEADER_UTILITIES} />;
  return <IconButton className="titlebar-btn" icon={<IconTerminal size={16} />}
    title={t("titlebar.terminal_btn")} onClick={() => usePanelStore.getState().openNewTab("terminal")} />;
}
