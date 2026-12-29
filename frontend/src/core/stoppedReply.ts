/** 仅在当前窗口内保留被中断时的可见正文，不伪造落库消息，不进入发送与撤销链路。 */
type Row = {
  id: number; session_id: number; thread_id: number | null; turn_id: number | null;
  sender_type: string; msg_type: string; content: Record<string,unknown>;
};
type Owner = { session: number; turn: number };
export type StoppedReply = Owner & { text: string; lastId: number };

function latest(rows: readonly Row[], owner: Owner) {
  for (let i=rows.length-1; i>=0; i--) {
    const item=rows[i];
    if (item.session_id===owner.session && item.turn_id===owner.turn && item.thread_id==null &&
        item.sender_type==="agent" && item.msg_type==="text") return item;
  }
}

export function captureStopped(rows: readonly Row[], owner: Owner, text: string): StoppedReply | null {
  if (!text.trim()) return null;
  const saved=latest(rows,owner);
  if (typeof saved?.content.text==="string" && saved.content.text.trim()===text.trim()) return null;
  return {...owner,text,lastId:saved?.id??0};
}

export function stoppedText(snapshot: StoppedReply | null, rows: readonly Row[], session: number | null, turn: number | null) {
  if (!snapshot || snapshot.session!==session || snapshot.turn!==turn) return "";
  const saved=latest(rows,snapshot);
  if ((saved?.id??0)>snapshot.lastId) return "";
  if (typeof saved?.content.text==="string" && saved.content.text.trim()===snapshot.text.trim()) return "";
  return snapshot.text;
}
