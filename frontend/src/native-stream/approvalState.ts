/** 只读服务端的待处理集合。未决状态来自当次会话实时通知和有版本保护的列表。 */
import type { NativeApproval, NativeStreamEvent, NativeStreamHost } from "./types";
type Data=Record<string,unknown>;
const object=(value:unknown):value is Data => !!value && typeof value==="object" && !Array.isArray(value);

function item(sessionId:number|null,raw:unknown):NativeApproval|undefined {
  if (!sessionId || !object(raw) || !object(raw.detail)) return;
  const id=raw.approval_id, detail=raw.detail;
  if (typeof id!=="string" || !id.trim()) return;
  if (raw.session_id!=null && raw.session_id!==sessionId) return;
  if (detail.session_id!=null && detail.session_id!==sessionId) return;
  if ((raw.session_id ?? detail.session_id)!==sessionId) return;
  if (detail.kind!=="tool_call" && detail.kind!=="question") return;
  return {id,sessionId,detail};
}

export function createPending(host:NativeStreamHost) {
  const closed=new Set<string>();
  function replaceApprovals(items:readonly unknown[]) {
    if (!Array.isArray(items)) return;
    const s=host.read(), unique=new Set<string>();
    const next:NativeApproval[]=[];
    for (const raw of items) {
      const action=item(s.sessionId,raw);
      if (!action || closed.has(action.id) || unique.has(action.id)) continue;
      next.push(action);
      unique.add(action.id);
    }
    // 先合并服务端次序；相同编号复用对象，以免新列表打断用户已填内容。
    const prev=s.approvals??[];
    host.write({approvals:next.map(x=>prev.find(y=>y.id===x.id && y.sessionId===x.sessionId)??x)});
  }
  function consume(frame:NativeStreamEvent) {
    const {event,payload:p}=frame;
    const s=host.read(), actions=s.approvals??[];
    if (event==="approval.request") {
      if (frame.replay || p.replay===true) return;
      const action=item(s.sessionId,p);
      if (!action || closed.has(action.id) || actions.some(x=>x.id===action.id)) return;
      host.write({approvals:[...actions,action]});
      return;
    }
    if (event==="approval.explain.delta") {
      const aid = typeof p.approval_id === "string" ? p.approval_id : "";
      const chunk = typeof p.delta === "string" ? p.delta : "";
      if (!aid || !chunk) return;
      if (actions.some(x=>x.id===aid)) {
        host.write({approvals:actions.map(x=>x.id!==aid?x:{
          ...x,
          explanation: { ...(x.explanation ?? {}), delta: ((x.explanation?.delta ?? "") + chunk).slice(0, 8000) },
        })});
      }
      return;
    }
    if (event==="approval.explain" || event==="approval.explain.done") {
      const aid = typeof p.approval_id === "string" ? p.approval_id : "";
      if (!aid || !object(p.explanation)) return;
      if (actions.some(x=>x.id===aid)) {
        host.write({approvals:actions.map(x=>x.id!==aid?x:{...x,explanation:{...(x.explanation??{}),...(p.explanation as NativeApproval["explanation"])}})});
      }
      return;
    }
    const id=event==="ack"?p.ref:p.approval_id;
    if (!id || typeof id!=="string" || !s.sessionId) return;
    if (event==="approval.response" || (event==="ack" && p.resolved===true)) {
      closed.add(id);
      if (closed.size>512) closed.delete(closed.values().next().value!);
      const next=actions.filter(x=>x.id!==id);
      if (next.length!==actions.length) host.write({approvals:next});
      return;
    }
    if (event==="ack" && p.resolved===false && actions.some(x=>x.id===id)) {
      const error=typeof p.error==="string" ? p.error : "未确认，请重试";
      host.write({approvals:actions.map(x=>x.id!==id?x:{...x,error})});
    }
  }
  return { replaceApprovals, consume, reset:()=>closed.clear() };
}
