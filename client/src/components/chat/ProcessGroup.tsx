/** plan-20261114-message-flow → plan-20261213-collab-v2：
 *  流式思考与相邻工具共享一个稳定的时序组；折叠态保持单行预览，按队列保证每次工具调用至少展示一次，
 *  运行中的工具调用与实时思考走流光展示，常规与协作模式完全一致。 */
import { memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useChatStore } from "../../store/chat";
import { useMergedThinkingText } from "../../store/streamMerged";
import { dropFlowExpand, liveThinkingKey, processGroupKey, thinkingKey, useFlowGroupExpand } from "../../store/flowExpand";
import { IconChevronRight } from "../icons";
import { ToolGlyph } from "../iconkit/ToolGlyphs";
import { ChatCollapse } from "./ChatCollapse";
import { ThinkingBlock } from "./ThinkingBlock";
import { ThinkingTicker } from "./ThinkingTicker";
import { ThinkingExpanded } from "./ThinkingExpanded";
import { firstIdOf, type ProcessItem, type TurnItem } from "./timeline";
import { processGroupState } from "./processGroupState";
import { useRunningTicker } from "./useRunningTicker";

interface Props {
  items: readonly TurnItem[];
  indices: number[];
  turnId: number | null;
  agentId?: number;
  flow: "main" | "subagent";
  active: boolean;
  liveThinking?: boolean;
  renderItem: (index: number, grouped?: boolean) => ReactNode;
}

const GroupView = memo(function GroupView({ items, indices, turnId, agentId, flow, active, renderItem, thinking = "" }: Props & { thinking?: string }) {
  const anchor = indices.length ? firstIdOf(items[indices[0]]) ?? indices[0] : "live";
  const key = indices.length ? processGroupKey(flow, turnId, agentId, anchor) : liveThinkingKey(flow === "subagent" ? agentId : undefined);
  useEffect(() => () => { if (anchor === "live") dropFlowExpand(key); }, [anchor, key]);
  return <ProcessGroupView expandKey={key} items={items} indices={indices} active={active} renderItem={renderItem}
    thinking={thinking} agentId={flow === "subagent" ? agentId : undefined} />;
});

/** plan-20261213-shared-flow → plan-20261213-collab-v2：
 *  常规模式与协作模式共用单行折叠预览与队列轮播，不渲染独立两行卡片。 */
export const ProcessGroupView = memo(function ProcessGroupView({
  items, indices, active, renderItem, expandKey, thinking = "", agentId, autoOpen = false, thinkingInline = false,
}: Pick<Props, "indices" | "active" | "renderItem" | "agentId"> & {
  items: readonly ProcessItem[];
  expandKey: string;
  thinking?: string;
  autoOpen?: boolean;
  thinkingInline?: boolean;
}) {
  // plan-20261114-message-flow：单行并入组或思考落库后，继承用户已经展开的内容。
  const memberKeys = indices.flatMap((index) => {
    const item = items[index];
    if (item.kind === "thinking") return ["expandKey" in item ? item.expandKey : thinkingKey(item.msg.id)];
    if (item.kind === "tools") return item.nodes.flatMap((node) => node.kind === "leaf" ? [node.leaf.callKey] : node.leaves.map((leaf) => leaf.callKey));
    return [];
  });
  const [open, setOpen] = useFlowGroupExpand(expandKey, memberKeys, autoOpen);
  const results = useChatStore((s) => s.runningToolResults);
  const state = useMemo(() => processGroupState(items, indices, active, results), [items, indices, active, results]);
  const seen = useRef(new Set(state.calls.map((call) => call.key)));
  // plan-tool-preview-restore：整轮运行不代表该组仍在执行；挂载时已有调用不补播，新增调用逐条入队至少展示一次。
  const [queue, setQueue] = useState<Array<{ key: string; text: string }>>([]);
  useEffect(() => {
    const added = state.calls.filter((call) => !seen.current.has(call.key));
    state.calls.forEach((call) => seen.current.add(call.key));
    if (active && !open && added.length) setQueue((old) => [...old, ...added]);
  }, [state.calls, active, open]);
  useEffect(() => {
    if (open || !active) { setQueue((old) => old.length ? [] : old); return; }
    if (!queue.length) return;
    const timer = window.setTimeout(() => setQueue((old) => old.slice(1)), 1200);
    return () => window.clearTimeout(timer);
  }, [open, active, queue]);
  const tick = useRunningTicker(state.previews.length > 1);
  /* plan-723-3029 R2：预览必须再受 active 约束一次，避免 active 由真翻假时多亮一帧预览扫光。 */
  const preview = active ? (queue[0]?.text ?? state.previews[tick % Math.max(1, state.previews.length)]) : undefined;
  const live = active && Boolean(thinking.trim());
  const running = Boolean(preview) || live;

  return (
    <div className="tc-node tc-process-group">
      <div className={`tc-row has-output tc-process-head${open ? " expanded" : ""}`}
        role="button" tabIndex={0} aria-expanded={open}
        onClick={() => setOpen(!open)}
        onKeyDown={(e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); setOpen(!open); } }}>
        <span className="tc-icon"><ToolGlyph tool={state.tool} size={16} /></span>
        {!open && preview ? (
          <span className="tc-process-preview text-shine" key={preview}>{preview}</span>
        ) : !open && live ? (
          <>
            <span className="tc-verb text-shine">正在思考</span>
            <span className="thinking-ticker-wrap"><ThinkingTicker text={thinking} /></span>
          </>
        ) : (
          <>
            <span className="tc-verb">{state.verb}</span>
            {state.summary && <><span className="tc-sep" aria-hidden>·</span><span className="tc-explore-summary">{state.summary}</span></>}
          </>
        )}
        <span className={`tc-chevron${open ? " open" : ""}`} aria-hidden><IconChevronRight size={11} /></span>
      </div>
      <ChatCollapse open={open}>
        <div className="tc-process-detail" data-running={running || undefined}>
          {indices.map((index) => renderItem(index, true))}
          {live && !thinkingInline && (indices.length === 0
            ? <ThinkingExpanded text={thinking} />
            : <ThinkingBlock text={thinking} active msgId={0} agentId={agentId} />)}
        </div>
      </ChatCollapse>
    </div>
  );
});

function MainLiveGroup(props: Props) {
  const thinking = useMergedThinkingText(Boolean(props.liveThinking));
  return <GroupView {...props} thinking={thinking} />;
}

function SubagentLiveGroup(props: Props) {
  const thinking = useChatStore((s) => props.liveThinking && props.agentId != null ? s.subagentThinking[props.agentId] ?? "" : "");
  return <GroupView {...props} thinking={thinking} />;
}

export function ProcessGroup(props: Props) {
  return props.flow === "main" ? <MainLiveGroup {...props} /> : <SubagentLiveGroup {...props} />;
}
