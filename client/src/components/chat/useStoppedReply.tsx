import { useLayoutEffect, useState } from "react";
import { captureStopped, stoppedText, type StoppedReply } from "../../../../frontend/src/core/stoppedReply";
import { useChatStore } from "../../store/chat";
import type { ChatState } from "../../store/chat.contracts";
import { rewriteDsmlForStream } from "./dsmlStream";
import { StreamingMarkdown } from "./StreamingMarkdown";
import { getTurnById } from "./timeline";

// 后端先发 turn.updated(cancelled)，后发 turn.interrupted；两者之间仍保留同一份预览。
function stopped(status: string | undefined) {
  return status === "interrupted" || status === "cancelled";
}

/** 监听状态边沿而非逐 token 订阅；只读主会话自己从运行切换到中断时的正文。 */
export function useStoppedReply(
  session: number | null, running: boolean, turns: ChatState["turns"], messages: ChatState["messages"],
) {
  const [preview, setPreview] = useState<StoppedReply | null>(null);
  useLayoutEffect(() => {
    if (session == null || !running) return;
    return useChatStore.subscribe((next, previous) => {
      if (next.isRunning || !previous.isRunning || next.currentSessionId !== session ||
          previous.currentSessionId !== session || next.sessionLoading) return;
      const turn = previous.runningTurnId;
      if (turn == null || next.interruptedTurnId !== turn || !stopped(getTurnById(next.turns, turn)?.status)) return;
      const body = rewriteDsmlForStream(Object.values(previous.streamingBuffers).join(""));
      setPreview(captureStopped(previous.messages, {session, turn}, body));
    });
  }, [session, running]);

  const interrupted = preview && !running && stopped(getTurnById(turns, preview.turn)?.status)
    ? preview.turn : null;
  const text = stoppedText(preview, messages, session, interrupted);
  useLayoutEffect(() => {
    if (preview && !text) setPreview(null);
  }, [preview, text]);
  if (!text) return null;
  const label = document.documentElement.dataset.lang === "en"
    ? "Stopped · Local preview" : "已停止 · 本地预览";
  return <div className="turn-group turn-flow" data-stopped-preview="" role="note" aria-label={label}>
    <div className="turn-agent-text"><StreamingMarkdown>{text}</StreamingMarkdown></div>
    <span className="loader-worktime">{label}</span>
  </div>;
}
