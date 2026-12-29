import { useContext, useMemo, useRef } from "react";
import type { MessageOut, TurnOut } from "@chatcoder/shared";
import { regenerateInput } from "../../../../frontend/src/core/failedReply";
import { useSideChatStore } from "../../store/sideChat";
import { refsOf } from "./AttachmentCard";
import { ConvoScopeContext, useFlowValue, useScopedGetter } from "./convoScope";
import { getTurnById, type TimelineEntry } from "./timeline";

const finished = new Set(["completed", "failed", "interrupted", "cancelled"]);

function declared(turns: readonly TurnOut[], session: number, id: number) {
  const turn = getTurnById(turns, id);
  if (!turn || turn.inherited || turn.session_id !== session || !finished.has(turn.status)) return undefined;
  return turn.user_message_id ?? null;
}

function candidates(entry: TimelineEntry) {
  if (entry.kind !== "turn" || !entry.turnId) return;
  // 合并展示的目标续跑、通知唤醒不是可重发的用户问题。
  const rows: MessageOut[] = [];
  for (const item of entry.items) {
    if (item.kind !== "user" || item.msg.turn_id !== entry.turnId) continue;
    rows.push(item.msg);
  }
  const first = rows[0];
  if (!first || rows.some(row => row.session_id !== first.session_id)) return;
  return { session: first.session_id, id: entry.turnId, rows };
}

/** 只重发已展示的原轮提问。展示时只查这一轮；显式点击时用最新消息和轮次再核对一次。 */
export function useRegenerate(entry: TimelineEntry, enabled: boolean) {
  const scoped = useScopedGetter();
  const side = useContext(ConvoScopeContext);
  const pending = useRef(false);
  const target = useMemo(() => enabled ? candidates(entry) : undefined, [entry, enabled]);
  const owner = useFlowValue(s => target ? declared(s.turns, target.session, target.id) : undefined);
  const source = useMemo(() => target && owner !== undefined
    ? regenerateInput(target.rows, target.session, target.id, owner) : undefined, [target, owner]);
  if (!source) return;

  return async () => {
    if (pending.current) return;
    const current = scoped();
    if (current.currentSessionId !== source.session || current.isRunning || current.runtimeHintTurnId != null) return;
    if (side == null && (current.sessionLoading || current.sessionLoadError)) return;
    const currentOwner = declared(current.turns, source.session, source.turn);
    if (currentOwner === undefined || currentOwner != null && currentOwner !== source.message) return;
    const latest = regenerateInput(current.messages, source.session, source.turn, currentOwner);
    if (!latest || latest.message !== source.message || latest.text !== source.text ||
        JSON.stringify(latest.attachments) !== JSON.stringify(source.attachments) ||
        JSON.stringify(latest.references?.refs) !== JSON.stringify(source.references?.refs)) return;
    const refs = latest.references ? refsOf(latest.references) : undefined;
    pending.current = true;
    try {
      if (side != null) {
        // 此处不是提交新草稿。下一条手动提问才应消费「引用主对话」选中的上下文。
        await useSideChatStore.getState().sendSide(side, {
          content: latest.text, attachments: latest.attachments, refs, fromHistory: true,
        });
      } else {
        await current.sendTurn(latest.text, latest.attachments, undefined, undefined, undefined, refs);
      }
    } finally {
      pending.current = false;
    }
  };
}
