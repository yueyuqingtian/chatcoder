/** Vue 单段与查找工具条共用消息插件目录，无需额外 React 根或每字独立挂载。 */
import { memo, useSyncExternalStore } from "react";
import { h } from "vue";
import type { OutlineBlock } from "../../../frontend/src/core/plainText";
import { OutlineText, FindInTranscript, PlainParagraph, FlowControl, type FindState, type FlowAction } from "../../../frontend/src/plugins/transcript";
import { installGroup } from "../../../frontend/src/core/plugins";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { GLYPHS } from "../components/icons";

const views = installGroup("workbench.transcript", { paragraph: PlainParagraph, outline: OutlineText, find: FindInTranscript,
  history: FlowControl, searchTrigger: FlowControl, latest: FlowControl });
export { views as transcriptViews };
if (import.meta.hot) import.meta.hot.dispose(views.dispose);
const icons = { up: GLYPHS.up, close: GLYPHS.close, search: GLYPHS.search, history: GLYPHS.history };

export const PlainPort = memo(function PlainPort({ source, live = false }: { source: string; live?: boolean }) {
  useSyncExternalStore(views.subscribe, views.version);
  const Paragraph = views.get("paragraph") ?? PlainParagraph;
  return <NaiveHost coalesceMount={!live} className={live ? "md-body md-body-stream" : "md-body"}
    data-rendered-length={live ? source.length : undefined} node={h(Paragraph, { source })} />;
});

export const OutlinePort = memo(function OutlinePort({ blocks }: { blocks: OutlineBlock[] }) {
  useSyncExternalStore(views.subscribe, views.version);
  const View = views.get("outline") ?? OutlineText;
  return <NaiveHost coalesceMount className="md-body" data-text-renderer="vue-outline" node={h(View, {blocks})} />;
});

export function FindPort({ state }: { state: FindState }) {
  useSyncExternalStore(views.subscribe, views.version);
  const Find = views.get("find") ?? FindInTranscript;
  return <NaiveHost className="wb-find-host" node={h(WorkbenchTheme, null, { default: () => h(Find, { state, icons }) })} />;
}

// 入口随插件撤销恢复默认组件，不卸载整个消息流；同一 action 仅传本动作的参数。
export const FlowControlPort = memo(function FlowControlPort(action: FlowAction) {
  useSyncExternalStore(views.subscribe, views.version);
  const Control = views.get(action.kind) ?? FlowControl;
  const icon = action.kind === "latest" ? GLYPHS.arrowDown : action.kind === "history" ? icons.history : icons.search;
  return <NaiveHost className="tf-control-host"
    node={h(WorkbenchTheme, null, { default: () => h(Control, { action, icon }) })} />;
});
