import { resolveFailedReply } from "../../../../frontend/src/core/failedReply";
import type { ChatGet, ChatState } from "../../store/chat.contracts";
import { refsOf } from "./AttachmentCard";
import { getTurnById } from "./timeline";

type Failure = NonNullable<ChatState["flowError"]>;

/** 只在用户明确点击时重发。事件至点击之间换页、重载、改写或重新进入运行态均须复核。 */
export function failedReplyAction(
  error: Failure, session: number | null, messages: ChatState["messages"], turns: ChatState["turns"],
  blocked: boolean, current: ChatGet,
) {
  const request=error.retrySource;
  const latest=(items: ChatState["turns"])=>{
    const turn=getTurnById(items,error.turnId);
    return turn?.session_id===session && turn.status==="failed" && !turn.inherited
      && (turn.user_message_id==null || turn.user_message_id===request?.message);
  };
  const payload=resolveFailedReply(messages,session,request);
  if (error.recovery==="home-draft") {
    return {text:error.text,retry:()=>{
      const view=current();
      if (view.currentSessionId===session && view.flowError===error) window.dispatchEvent(new CustomEvent("chatcoder:new-task"));
    }};
  }
  // 非执行类错误（例如撤销或审核失败）没有发送授权。重试这些操作不能变成重发消息。
  if (!request) return {text:error.text};
  const english=document.documentElement.dataset.lang==="en";
  const reason=english ? "Not sent. The original request could not be identified." : "未发送：无法确定这轮的原始提问";
  if (!payload || request.turn!==error.turnId) return {text:reason+"\n"+error.text};
  if (!latest(turns)) return {text:(english ? "Not sent. The turn status has changed." : "未发送：这轮的状态已更新")+"\n"+error.text};
  if (blocked) return {text:error.text};
  return {text:error.text,retry:()=>{
    const view=current();
    if (view.currentSessionId!==session || view.flowError!==error || view.isRunning ||
        view.runtimeHintTurnId!=null || view.sessionLoading || view.sessionLoadError) return;
    const fresh=resolveFailedReply(view.messages,view.currentSessionId,request);
    if (!fresh || !latest(view.turns) || fresh.text!==payload.text ||
        JSON.stringify(fresh.attachments)!==JSON.stringify(payload.attachments) ||
        JSON.stringify(fresh.references?.refs)!==JSON.stringify(payload.references?.refs)) {
      view.setFlowError(reason+"\n"+error.text,error.turnId);
      return;
    }
    // 先消费本卡，防止同一帧二次点击被送入排队托盘。
    view.clearFlowError();
    void view.sendTurn(fresh.text,fresh.attachments,undefined,undefined,undefined,
      fresh.references ? refsOf(fresh.references) : undefined);
  }};
}
