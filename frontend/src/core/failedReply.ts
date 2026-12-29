/** 错误卡只记住失败时可唯一定位的来源；不把正文、附件或草稿复制进错误记录。 */
type InputRow = {
  id: number; session_id: number; turn_id: number | null; thread_id: number | null;
  sender_type: string; msg_type: string; content: Record<string, unknown>;
};
export interface FailedReply {
  session: number;
  turn: number;
  message: number | null;
  explicit?: boolean;
}

function question(rows: readonly InputRow[], session: number, turn: number, expected?: number | null, allowFiles = false) {
  if (!Number.isSafeInteger(session) || session < 1 || !Number.isSafeInteger(turn) || turn < 1) return;
  let found: InputRow | undefined;
  for (let i=rows.length-1; i>=0; i--) {
    const item=rows[i];
    if (item.session_id!==session || item.turn_id!==turn || item.thread_id!=null || item.sender_type!=="user") continue;
    // 以轮次声明的首条用户消息为准。旧数据缺少该字段时只接受唯一可辨的提问。
    if (expected!=null && item.id!==expected) continue;
    if (found || item.msg_type!=="text" || item.content?.fork_history || item.content?.subagent_wakeup ||
        item.content?.goal_continuation || item.content?.workflow_wakeup || !Number.isSafeInteger(item.id)
        || item.id<=0 || item.id>=1e12) return;
    found=item;
  }
  if (typeof found?.content?.text!=="string") return;
  const files = found.content.attachments;
  if (!found.content.text.trim() && !(allowFiles && Array.isArray(files) && files.length)) return;
  return found;
}

export function failedReply(rows: readonly InputRow[], session: number, turn: number, expected?: number | null): FailedReply {
  const message=question(rows, session, turn, expected)?.id ?? null;
  return expected!=null ? {session, turn, message, explicit:true} : {session, turn, message};
}

const referenceKinds=new Set(["file","dir","skill","mcp","plugin","session","microapp","ui-selection"]);
const validList=(value:unknown, accepts:(item:Record<string, unknown>)=>boolean): value is Record<string,unknown>[] =>
  Array.isArray(value) && value.every(item=>!!item && typeof item==="object" && !Array.isArray(item) && accepts(item));

export function resolveFailedReply(rows: readonly InputRow[], session: number | null, owner?: FailedReply) {
  if (!owner || owner.message==null || owner.session!==session) return;
  const item=question(rows,session,owner.turn,owner.explicit ? owner.message : null);
  if (!item || item.id!==owner.message) return;
  return safeInput(item);
}

/** 仅供明示的「重新生成」操作。与失败卡共用身份和附件校验，另允许只含附件的提问。 */
export function regenerateInput(rows: readonly InputRow[], session: number, turn: number, expected: number | null) {
  const item = question(rows, session, turn, expected, true);
  if (!item) return;
  const payload = safeInput(item);
  return payload ? {session, turn, message:item.id, ...payload} : undefined;
}

function safeInput(item:InputRow) {
  const {text,attachments,refs}=item.content;
  if (typeof text!=="string") return;
  if (attachments!=null && !validList(attachments,a=>typeof a.path==="string" && !!a.path
      && typeof a.url==="string" && !!a.url)) return;
  if (refs!=null && !validList(refs,r=>typeof r.kind==="string" && referenceKinds.has(r.kind)
      && typeof r.value==="string" && !!r.value && typeof r.label==="string")) return;
  return {text, attachments:attachments?.length ? attachments : undefined, references:refs?.length ? item.content : undefined};
}
