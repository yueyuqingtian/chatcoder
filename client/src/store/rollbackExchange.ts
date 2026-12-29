import { api, type AttachmentInfo, type MessageOut, type TurnOut } from "../api/client";
import { parseRefLines } from "../utils/refLines";
import { type ComposerRefDraft, draftOwner, useDraftsStore } from "./drafts";

type Source = { turns: TurnOut[]; messages: MessageOut[] };
type Restore = { text: string; attachments: AttachmentInfo[]; refs: ComposerRefDraft[] };
type Receiver = (next: Restore) => void;
// 同一个应用内，同一时刻只能确认一笔撤销。预览是一次性读，不进历史快照。
let sequence=0;
let writing=false;
const receivers=new Map<string,Receiver>();

export function ownsTurn(source:Source|undefined, sid:number, tid:number) {
  if(!source)return false;
  const turn=source.turns.find(t=>t.id===tid);
  return turn?turn.session_id===sid&&turn.status!=="rolled_back":
    source.messages.some(m=>m.turn_id===tid&&m.session_id===sid);
}

export function observeRestore(key:string,receiver:Receiver){
  receivers.set(key,receiver);
  return ()=>{if(receivers.get(key)===receiver)receivers.delete(key);};
}
export function appendDraft(old:string,text:string){
  return !text?old:!old?text:old+(old.endsWith("\n")?"":"\n")+text;
}

export function previewLease(){
  if(writing)return;
  const ticket=++sequence;
  return ()=>ticket===sequence&&!writing;
}

export async function readPreview(turnId:number){
  const item=await api.rollbackPreview(turnId);
  if(item?.ok!==true||item.turn_id!==turnId||!Array.isArray(item.files)){
    throw new Error("回滚预览与当前轮次不一致。请刷新会话后重新核对。");
  }
  return {turnId,files:item.files,conflicts:item.conflicts??[],affected:item.affected};
}

// 仅用户点击确认后调用。成功回执与后续读取失败分离；迟到时只合入原草稿，绝不覆盖新文字。
export async function runRollback(sid:number,turnId:number,restore:boolean,allowPartial:boolean){
  if(writing)throw new Error("上一笔回滚尚未结束，请稍后核对。");
  const owns=draftOwner(String(sid));
  writing=true;
  ++sequence;
  try {
    const result=await api.rollbackTurn(turnId,{restore_to_composer:restore,allow_partial:allowPartial});
    if(result?.ok!==true||result.turn_id!==turnId){
      throw new Error("无法核实回滚结果，请刷新会话核对后再操作。");
    }
    if(!restore||!owns())return;
    const {text,refs}=parseRefLines(result.user_message??"");
    const files=Array.isArray(result.user_attachments)
      ? result.user_attachments.filter(a=>a&&typeof a.file_id==="string").map(a=>a as unknown as AttachmentInfo):[];
    const restored={text,refs:Array.isArray(result.user_refs)?result.user_refs:refs,attachments:files};
    if(!text&&!files.length&&!restored.refs.length)return;
    const key=String(sid);
    const receive=receivers.get(key);
    if(receive){receive(restored);return;}
    const drafts=useDraftsStore.getState();
    const draft=drafts.getDraft(key);
    if(!draft)return; // 已删除的草稿不复活
    const merged=[...(draft.refs??[])];
    for(const ref of restored.refs)if(!merged.some(r=>r.kind===ref.kind&&r.value===ref.value))merged.push(ref);
    drafts.patchDraft(key,{text:appendDraft(draft.text,text),refs:merged,
      attachments:[...(draft.attachments??[]),...files]});
  }finally{
    writing=false;
  }
}
