/** plan-20261216：标题栏适配不应提前加载阅读索引。入口同步响应槽位变化，阅读器仅在请求时挂载。 */
import { lazy, Suspense, useEffect, useState } from "react";
import { ErrorBoundary } from "../components/ErrorBoundary";
import { useChatStore } from "../store/chat";
import { getActivePlugin, PluginSlot, useActivePlugin } from "./registry";

const ReaderPort = lazy(() => import("./ReaderPort").then(m => ({ default: m.ReaderPort })));

/** 常规会话保留所有交互操作；有待处理审批、计划或外部定位时自动切回原文。 */
export function useCanRead() {
  const needsAction = useChatStore(s => Boolean(s.pendingApproval || s.pendingPlan || s.pendingPlanTurn ||
    s.scrollTarget || s.approvalQueue.length || s.flowError));
  const flow = useActivePlugin("message-flow");
  return !needsAction && flow?.id === "builtin.message-flow";
}

export function SessionFlow() {
  const sid = useChatStore(s => s.currentSessionId);
  const needsAction = !useCanRead();
  const [readerId, select] = useState<number | null>(null);
  useEffect(() => {
    const open = () => {
      if (getActivePlugin("message-flow")?.id !== "builtin.message-flow" || needsAction) return;
      select(old => old === sid ? null : sid);
    };
    window.addEventListener("chatcoder:read-session", open);
    return () => window.removeEventListener("chatcoder:read-session", open);
  }, [sid, needsAction]);
  useEffect(() => { select(null); }, [sid, needsAction]);
  if (readerId !== sid || sid == null || needsAction) return <PluginSlot slot="message-flow" />;
  return <ErrorBoundary variant="panel" fallback={<PluginSlot slot="message-flow" />}>
    <Suspense fallback={<PluginSlot slot="message-flow" />}>
      <ReaderPort key={sid} sid={sid} close={() => select(null)} />
    </Suspense>
  </ErrorBoundary>;
}

