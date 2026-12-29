/** plan-20261114-message-flow → plan-20261213-collab-v2：
 *  流式思考与相邻工具共享一个稳定的时序组；折叠态保持单行预览，低频调用逐条显示，高频按窗口合并计数，所有明细可展开回看，
 *  运行中的工具调用与实时思考走流光展示，常规与协作模式完全一致。 */
import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { useChatStore } from "../../store/chat";
import { useContext, useSyncExternalStore } from "react";
import { scopedLiveFeed } from "../../store/liveFeed";
import { ConvoScopeContext } from "./convoScope";
import { dropFlowExpand, liveThinkingKey, processGroupKey, thinkingKey, useFlowGroupExpand } from "../../store/flowExpand";
import { IconChevronRight } from "../icons";
import { ToolGlyph } from "../iconkit/ToolGlyphs";
import { ChatCollapse } from "./ChatCollapse";
import { ThinkingBlock } from "./ThinkingBlock";
import { ThinkingTicker } from "./ThinkingTicker";
import { ThinkingExpanded } from "./ThinkingExpanded";
import { firstIdOf, type ProcessItem, type TurnItem } from "./timeline";
import { processGroupState } from "./processGroupState";
import {makePreviewClock,pulseText,type Pulse} from "../../../../frontend/src/core/processCadence";
import {ProcessPort,nativeProcess} from "../../plugins/ProcessPort";
import { FlowVisibilityContext,useRunningTicker } from "./useRunningTicker";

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
  return <ProcessGroupView chatContext expandKey={key} items={items} indices={indices} active={active} renderItem={renderItem}
    thinking={thinking} agentId={flow === "subagent" ? agentId : undefined} />;
});

/** plan-20261213-shared-flow → plan-20261213-collab-v2：
 *  常规模式与协作模式共用单行折叠预览与队列轮播，不渲染独立两行卡片。 */
export const ProcessGroupView = memo(function ProcessGroupView({
  items, indices, active, renderItem, expandKey, thinking = "", agentId, autoOpen = false, thinkingInline = false, chatContext=false,
}: Pick<Props, "indices" | "active" | "renderItem" | "agentId"> & {
  items: readonly ProcessItem[];
  expandKey: string;
  thinking?: string;
  autoOpen?: boolean;
  thinkingInline?: boolean;
  chatContext?: boolean;
}) {
  // plan-20261114-message-flow：单行并入组或思考落库后，继承用户已经展开的内容。
  const memberKeys = useMemo(()=>indices.flatMap((index) => {
    const item = items[index];
    if (item.kind === "thinking") return ["expandKey" in item ? item.expandKey : thinkingKey(item.msg.id)];
    if (item.kind === "tools") return item.nodes.flatMap((node) => node.kind === "leaf" ? [node.leaf.callKey] : node.leaves.map((leaf) => leaf.callKey));
    return [];
  }),[indices,items]);
  const [open, setOpen] = useFlowGroupExpand(expandKey, memberKeys, autoOpen);
  const visible=useContext(FlowVisibilityContext);
  const enabled=visible&&active&&!open;
  const side=useContext(ConvoScopeContext);
  const results=useChatStore(s=>active&&chatContext&&side===null?s.runningToolResults:undefined);
  const state=useMemo(()=>processGroupState(items,indices,active,results,enabled),
    [items,indices,active,results,enabled]);
  const [pulse,setPulse]=useState<Pulse>();
  const cadence=useMemo(()=>makePreviewClock(setPulse),[]);
  useEffect(()=>()=>cadence.dispose(),[cadence]);
  useEffect(()=>{cadence.sync(expandKey,state.calls,enabled);},[expandKey,cadence,state.calls,enabled]);
  const recent=enabled&&pulse?.group===expandKey?pulseText(pulse):undefined;
  const tick=useRunningTicker(enabled&&!recent&&state.previews.length>1);
  const preview=enabled?(recent??state.previews[tick%Math.max(1,state.previews.length)]):undefined;
  const live = active && Boolean(thinking.trim());
  const running = Boolean(preview) || live;

  return (
    <div className="tc-node tc-process-group">
      {nativeProcess?<ProcessPort open={open} tool={state.tool} verb={state.verb} summary={state.summary}
        preview={preview} thinking={live?thinking:undefined} toggle={()=>setOpen(!open)}/>:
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
      </div>}
      <ChatCollapse open={open}>{()=>
        <div className="tc-process-detail" data-running={running || undefined}>
          {indices.map((index) => renderItem(index, true))}
          {live && !thinkingInline && (indices.length === 0
            ? <ThinkingExpanded text={thinking} />
            : <ThinkingBlock text={thinking} active msgId={0} agentId={agentId} />)}
        </div>}
      </ChatCollapse>
    </div>
  );
});

const passive = () => () => {};
function MainLiveGroup(props: Props) {
  const side = useContext(ConvoScopeContext);
  const feed = useMemo(() => scopedLiveFeed(side), [side]);
  const thinking = useSyncExternalStore(props.liveThinking ? feed.subscribe : passive,
    () => props.liveThinking ? feed.read().thinking : "",()=>"");
  return <GroupView {...props} thinking={thinking} />;
}

function SubagentLiveGroup(props: Props) {
  const thinking = useChatStore((s) => props.liveThinking && props.agentId != null ? s.subagentThinking[props.agentId] ?? "" : "");
  return <GroupView {...props} thinking={thinking} />;
}

export function ProcessGroup(props: Props) {
  return props.flow === "main" ? <MainLiveGroup {...props} /> : <SubagentLiveGroup {...props} />;
}
