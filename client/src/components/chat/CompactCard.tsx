import { oldStatus, CompactFacts, CompactTitle, CompactWindow } from "../../plugins/MessageCardStatus";
/** CompactCard（v30.1）：上下文压缩块卡片——工具调用统计风格。
 *
 * 由 context_compressor 落库的 SUMMARY 消息（content.checkpoint === true）渲染：
 * - 折叠行（对齐 ToolTree 工具调用行）：图标 + 「上下文压缩 #序号」+ 统计
 *   （遮蔽 N 条消息 · 节省 X tokens）+ 触发标签 + 展开箭头；
 * - 展开态：压缩索引信息 + checkpoint 摘要（Markdown）+ 被压缩消息原文列表
 *   （按需从 /sessions/{id}/compactions/{id}/messages 拉取）+ 「还原」按钮
 *   （调用 restore 接口把被压缩消息恢复回上下文构建）。
 * - 被压缩消息本身不隐藏：仍按时间线排序展示；本卡片是压缩块的折叠入口与还原出口。
 */
import { memo, useState } from "react";
import type { MessageOut } from "../../api/client";
import { api } from "../../api/client";
import { useCardOwner } from "../../plugins/MessageCardScope";
import { draftOwner } from "../../store/drafts";
import { useScoped } from "./convoScope";
import { MarkdownContent } from "../MarkdownContent";
import { IconChevronRight, IconCompress, IconRotateCcw } from "../icons";
import { ChatCollapse } from "./ChatCollapse";

const OPEN_TAG = "<compacted-summary>";
const CLOSE_TAG = "</compacted-summary>";

/** 从 checkpoint 帧文本中提取摘要正文（剥掉 preamble 与帧标签）。 */
export function extractCheckpointText(raw: string): string {
  if (raw.includes(OPEN_TAG)) {
    const inner = raw.split(OPEN_TAG)[1];
    if (inner) {
      const body = inner.split(CLOSE_TAG)[0] ?? inner;
      return body.trim();
    }
  }
  return raw.trim();
}

/** 被压缩消息 → 单行摘要文本（展开态原文列表用）。 */
function restoredLine(m: MessageOut): { role: string; text: string } {
  const c = m.content as Record<string, unknown>;
  if (m.msg_type === "tool_call") {
    return { role: "工具调用", text: `${String(c.tool ?? "unknown")}(${JSON.stringify(c.args ?? {})})` };
  }
  if (m.msg_type === "tool_result") {
    return { role: "工具结果", text: String(c.output ?? c.error ?? "(无输出)") };
  }
  if (m.msg_type === "thinking") {
    return { role: "思考", text: String(c.text ?? "") };
  }
  const role = m.sender_type === "user" ? "用户" : m.sender_type === "system" ? "系统" : String(c.agent_name ?? "AI");
  return { role, text: String(c.text ?? c.note ?? "(非文本)") };
}

export const CompactCard = memo(function CompactCard({ msg }: { msg: MessageOut }) {
  const {id,key}=useCardOwner();
  const checkpoint=String((msg.content as Record<string,unknown>).compaction_id??"");
  return <OwnedCheckpoint key={[key,msg.id,msg.turn_id,checkpoint].join("/")} msg={msg}
    sessionId={msg.session_id===id?id:null}/>;
});

function OwnedCheckpoint({msg,sessionId}:{msg:MessageOut;sessionId:number|null}){
  const c = msg.content as Record<string, unknown>;
  const [open, setOpen] = useState(false);
  const [restoredMsgs, setRestoredMsgs] = useState<MessageOut[] | null>(null);
  const [loadingMsgs, setLoadingMsgs] = useState(false);
  const [restoring, setRestoring] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const refreshMessages=useScoped("refreshMessages");

  const inner = extractCheckpointText(String(c.text ?? ""));
  const compactionId = String(c.compaction_id ?? "");
  const index = Number(c.index ?? 0);
  const shadowedIds = Array.isArray(c.shadowed_ids) ? (c.shadowed_ids as number[]) : [];
  const shadowedTokens = Number(c.shadowed_tokens ?? 0);
  const savedTokens = Number(c.saved_tokens ?? 0);
  // plan-548-2277：压缩时同一次调用归档的会话记忆条数（0 = 本次无归档，不展示）
  const sessionMemoryCount = Number(c.session_memory_count ?? 0);
  const restored = c.restored === true;
  const trigger = String(c.trigger ?? "pressure");
  const triggerLabel = trigger === "context-overflow" ? "溢出恢复" : "压力触发";
  const legacy=oldStatus();

  const toggle = () => {
    const next = !open;
    setOpen(next);
    // 首次展开时按需拉取被压缩消息原文（还原查看）
    if (next && restoredMsgs == null && compactionId && sessionId != null && !loadingMsgs) {
      setLoadingMsgs(true);
      setError(null);
      const owns=draftOwner(String(sessionId));
      api.getCompactedMessages(sessionId, compactionId)
        .then((msgs) => {
          if(owns())setRestoredMsgs(msgs.filter(m=>m.session_id===sessionId));
        })
        .catch((e) => setError(String(e)))
        .finally(() => setLoadingMsgs(false));
    }
  };

  const handleRestore = () => {
    if (restoring || !compactionId || sessionId == null) return;
    const owns=draftOwner(String(sessionId));
    setRestoring(true);
    setError(null);
    api.restoreCompaction(sessionId, compactionId)
      .then(() => {
        if(!owns())return;
        setOpen(false);
        setRestoredMsgs(null);
        void refreshMessages();
      })
      .catch((e) => setError(String(e)))
      .finally(() => setRestoring(false));
  };

  return (
    <div className={`compact-card${open ? " open" : ""}${restored ? " restored" : ""}`}>
      {!legacy ? <CompactTitle open={open} index={index} count={shadowedIds.length} saved={savedTokens}
        trigger={restored ? "已还原" : triggerLabel} toggle={toggle} /> :
      <div
        className={`compact-card-row${open ? " expanded" : ""}`}
        role="button"
        tabIndex={0}
        aria-expanded={open}
        onClick={toggle}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") { e.preventDefault(); toggle(); }
        }}
      >
        <span className="compact-card-icon"><IconCompress size={14} /></span>
        <span className="compact-card-title">{restored ? "上下文已还原" : "上下文已自动压缩"}</span>
        <span className={`compact-card-chevron${open ? " open" : ""}`}>
          <IconChevronRight size={13} />
        </span>
      </div>}
      {/* plan-20261019-motion-sweep：展开 / 收起走 ChatCollapse（消息流内联展开块的统一容器）；
          此前是 `{open && …}` 条件渲染，点一下整块瞬间出现 / 消失。 */}
      <ChatCollapse open={open}>
        <div className="compact-card-body" data-reading={legacy ? undefined : "vue"}>
          {!legacy ? <CompactFacts index={index} ids={shadowedIds} tokens={shadowedTokens}
            memory={sessionMemoryCount} restored={restored} canRead={Boolean(compactionId && sessionId != null)} /> :
          <div className="compact-card-meta">
            {index > 0 && <span>#{index}</span>}
            <span className="compact-card-trigger">{restored ? "已还原" : triggerLabel}</span>
            {shadowedIds.length > 0 && <span>{shadowedIds.length} 条消息（ID {shadowedIds[0]}…{shadowedIds[shadowedIds.length - 1]}）</span>}
            {savedTokens > 0 && <span>节省 {savedTokens.toLocaleString()} tokens</span>}
            {shadowedTokens > 0 && <span>原占用 {shadowedTokens.toLocaleString()} tokens</span>}
            {sessionMemoryCount > 0 && (
              <span>已归档 {sessionMemoryCount} 条会话记忆（memory_search 可按需检索）</span>
            )}
            {index > 0 && <span>AI 可用 compaction_view 按 #{index} 查看压缩前消息</span>}
          </div>}
          {!restored && (
            <div className="compact-card-actions">
              <button type="button" className="compact-card-restore-btn" onClick={handleRestore} disabled={restoring || !compactionId || sessionId == null}>
                <IconRotateCcw size={11} />
                {restoring ? "还原中…" : "还原被压缩消息"}
              </button>
            </div>
          )}
          <div className="compact-card-subtitle">{legacy ? "Checkpoint 摘要" : "压缩摘要"}</div>
          <MarkdownContent>{inner}</MarkdownContent>
          <div className="compact-card-subtitle">压缩前消息（原文）</div>
          {loadingMsgs ? (
            <div className="compact-card-loading">加载原文…</div>
          ) : error ? (
            <div className="compact-card-loading">{error}</div>
          ) : restoredMsgs == null ? (
            <div className="compact-card-loading">{legacy
              ? "被压缩消息保留在会话中，AI 可按索引查看（compaction_view）。"
              : "此处暂时无法查看压缩前的原文。"}</div>
          ) : restoredMsgs.length === 0 ? (
            <div className="compact-card-loading">{legacy ? "该压缩块没有遮蔽消息。" : "这份摘要没有对应的原文。"}</div>
          ) : (
            !legacy ? <CompactWindow id={compactionId} count={restoredMsgs.length} get={i => restoredLine(restoredMsgs[i])} /> :
            <div className="compact-restored-list">
              {restoredMsgs.map((m) => {
                const { role, text } = restoredLine(m);
                return (
                  <div key={m.id} className="compact-restored-msg">
                    <span className="compact-restored-role">{role}</span>
                    <span className="compact-restored-text">{text}</span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </ChatCollapse>
    </div>
  );
}

/** v30: "压缩中"进度卡——compact.started 后消息流尾部展示，完成后消失。
 *  plan-238-1188: 复用工具行规格（tc-row）——16px 图标 / tc-verb 流光动词 /
 *  tc-query 统计，与"正在执行"工具行同构，不再自成一派（原先 12px 图标 +
 *  行尾右吊呼吸点，视觉上明显异类）。 */
export function CompactingCard({ info }: { info: { usedTokens?: number; contextWindow?: number; ratio?: number } | null }) {
  const ratio = info?.ratio;
  const used = info?.usedTokens;
  const window_ = info?.contextWindow;
  return (
    <div className="tc-node compacting-node">
      <div className="tc-row compacting-row">
        <span className="tc-icon"><IconCompress size={16} /></span>
        <span className="tc-verb text-shine">正在压缩上下文</span>
        {used != null && (
          <span className="tc-query">
            占用 {used.toLocaleString()} tokens{ratio != null ? `（${ratio}%）` : ""}
            {window_ != null ? ` / ${window_.toLocaleString()}` : ""}
          </span>
        )}
      </div>
    </div>
  );
}
