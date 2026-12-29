import {get} from "../../../../client/src/api/client.transport";
import type {MessagePage} from "../../../../client/src/api/client.timelineTypes";
import type {MessageOut,TurnOut} from "@chatcoder/shared";

export type ChildOwner={project:number;parent:number;child:number};
type Witness={project_id:number;parent_session_id:number;session_id:number;project_created_at:string;parent_created_at:string;session_created_at:string};
type Receipt={read_only:true;scope:Witness;title:string|null;page:MessagePage;turns:TurnOut[]};
export type ChildLine={id:number;who:"user"|"assistant"|"tool"|"status";text:string;files?:{name:string;bytes:number|null}[];callId?:number;target?:string;ok?:boolean;kind?:"call"|"result";turn:number|null};
const safe=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0;
const stamp=(s:unknown):s is string=>typeof s==="string"&&s.length>0&&s.length<=96;
const exact=(a:Witness,b:Witness)=>a.session_id===b.session_id&&a.project_id===b.project_id&&a.parent_session_id===b.parent_session_id&&
 a.project_created_at===b.project_created_at&&a.parent_created_at===b.parent_created_at&&a.session_created_at===b.session_created_at;
function renderable(m:MessageOut):ChildLine|undefined{
 const c=m.content;if(!c||typeof c!=="object")return;
 if(c.thinking===true||m.msg_type==="thinking")return;
 // 只展示公开正文、工具的动作名和离线回执存在状态；不把工具参数、私密推理、令牌、结果正文或 UI 命令交给 DOM。
 if(m.msg_type==="text"&&["user","agent","assistant"].includes(m.sender_type)){
  const text=typeof c.text==="string"?c.text:"";
  const files=m.sender_type==="user"&&Array.isArray(c.attachments)?c.attachments.slice(0,24).flatMap(a=>{
   if(!a||typeof a!=="object"||typeof a.filename!=="string"||!a.filename.trim()||a.filename.length>200||/[\\/:\u0000-\u001f\u007f]/.test(a.filename)||/^\.{1,2}$/.test(a.filename))return [];
   return [{name:a.filename,bytes:typeof a.size==="number"&&Number.isSafeInteger(a.size)&&a.size>=0?a.size:null}];
  }):[];
  if(!text&&!files.length)return;
  return {id:m.id,who:m.sender_type==="user"?"user":"assistant",text,files,turn:m.turn_id};
 }
 if(["tool_call","tool_result"].includes(m.msg_type)&&m.turn_id!==null){
  const n=c.name??c.tool_name??c.tool;
  const label=typeof n==="string"&&/^[\p{L}\p{N}._:/-]{1,96}$/u.test(n)?n:"工具";
  return {id:m.id,who:"tool",kind:m.msg_type==="tool_call"?"call":"result",text:label,turn:m.turn_id,
   callId:safe(c.call_message_id)?c.call_message_id:undefined,ok:typeof c.ok==="boolean"?c.ok:undefined,
   target:typeof c.target_label==="string"&&c.target_label.length<160&&!/[\\/:\u0000-\u001f]/.test(c.target_label)?c.target_label:undefined};
 }
}
export async function readChildPage(o:ChildOwner,signal:AbortSignal|undefined,before?:number,previous?:{witness:Witness;revision:number}){
 const query=new URLSearchParams({project_id:String(o.project),parent_session_id:String(o.parent),limit:"60"});
 if(before!==undefined)query.set("before_id",String(before));
 // 一个本地后端读事务完成归属校验与数据读取；不可降级到彼此独立的详情和消息接口。
 const data=await get<Receipt>("/turns/sessions/"+o.child+"/subsession-history?"+query.toString(),signal,"refresh");
 const w=data?.scope,p=data?.page;
 if(data?.read_only!==true||!w||o.child!==w.session_id||o.project!==w.project_id||o.parent!==w.parent_session_id||
    !stamp(w.parent_created_at)||!stamp(w.session_created_at)||!stamp(w.project_created_at)||(data.title!==null&&typeof data.title!=="string")||
    !p||!Array.isArray(p.items)||!Array.isArray(p.context)||p.items.length>60||!Array.isArray(data.turns)||!Number.isSafeInteger(p.revision)||p.revision<0)throw Error("invalid_scope");
 if(previous&&(!exact(w,previous.witness)||p.revision!==previous.revision))throw Error("changed_snapshot");
 const ids=new Set(data.turns.map(t=>t.id));
 if(ids.size!==data.turns.length||data.turns.some(t=>!safe(t.id)||t.session_id!==o.child||t.inherited===true))throw Error("foreign_turn");
 for(const r of [...p.items,...p.context])if(!r||!safe(r.id)||r.session_id!==o.child||r.thread_id!=null||r.turn_id!=null&&(!safe(r.turn_id)||!ids.has(r.turn_id)))throw Error("foreign_message");
 if(before&&p.items.some(r=>r.id>=before))throw Error("invalid_window");
 if(p.has_before&&(!safe(p.before_id)||before!==undefined&&p.before_id>=before))throw Error("invalid_cursor");
 return {scope:w,revision:p.revision,title:data.title??"",lines:p.items.flatMap(m=>{const x=renderable(m);return x?[x]:[];}),cursor:p.has_before?p.before_id:null};
}
