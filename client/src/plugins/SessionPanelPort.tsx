/** plan-20261216：React 仅向 Vue 持有的三个挂载点提供存量业务适配器。
 * 未安装布局或手动回退时保留原容器。挂载前不提前创建第二套输入框和订阅。 */
import { useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import { createPortal } from "react-dom";
import { h, render } from "vue";
import { installGroup } from "../../../frontend/src/core/plugins";
import { SessionFrame, type SessionSource, type SessionTargets } from "../../../frontend/src/plugins/sessionFrame";
import { useUiStore } from "../store/ui";
import { ContentWidthResizer } from "../components/chat/ContentWidthResizer";
import { SessionToolCard } from "./DeferredTools";
import { SessionFlow } from "./ReaderSwitch";
import { PluginSlot } from "./registry";

const frames = installGroup("workbench.session-layout", { frame: SessionFrame });
if (import.meta.hot) import.meta.hot.dispose(frames.dispose);
const selected = () => frames.get("frame");

function Tools({ port }: { port: SessionTargets }) {
  // 缺口由正变零时才更新工具卡。正文、输入法和草稿不受此处的尺寸变化影响。
  const fit = useSyncExternalStore(port.subscribe, port.fit, port.fit);
  return <SessionToolCard fit={fit} onFormChange={port.change} />;
}

export function SessionPanelPort({ fallback }: { fallback: ReactElement }) {
  const View = useSyncExternalStore(frames.subscribe, selected, selected);
  const root = useRef<HTMLDivElement>(null);
  const [ports, setPorts] = useState<SessionTargets>();
  const [unavailable, setUnavailable] = useState(false);
  useLayoutEffect(() => {
    const host = root.current;
    if (!View || !host || unavailable) return;
    let ready = false;
    const source: SessionSource = {
      host,
      width: () => useUiStore.getState().contentMaxWidth,
      watchWidth: listener => useUiStore.subscribe((now, old) => {
        if (now.contentMaxWidth !== old.contentMaxWidth) listener(now.contentMaxWidth);
      }),
      attach(next) {
        if (ready || ![next.flow, next.composer, next.overlay].every(node => host.contains(node))) return;
        ready = true;
        setPorts(next);
      },
    };
    try {
      render(h(View, { source }), host);
    } catch {
      ready = false;
    }
    if (!ready) setUnavailable(true);
    return () => { render(null, host); };
  }, [View, unavailable]);
  if (!View || unavailable) return fallback;
  return (
    <>
      <div ref={root} className="chat-panel" data-session-frame="vue" />
      {ports && createPortal(<SessionFlow />, ports.flow, "flow")}
      {ports && createPortal(<PluginSlot slot="composer" />, ports.composer, "composer")}
      {ports && createPortal(<>
        <Tools port={ports} />
        <ContentWidthResizer hostRef={root} />
      </>, ports.overlay, "tools")}
    </>
  );
}
