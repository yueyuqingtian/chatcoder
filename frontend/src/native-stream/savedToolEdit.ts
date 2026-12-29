import type { MessageOut,TurnOut } from "@chatcoder/shared";

export type SavedToolTarget=Readonly<{
  session:number;turn:number;message:number;callKey:string;path:string;
  tool:"fs_write"|"editor_apply_diff"|"multi_file_edit";
}>;
type Line=Readonly<{type:"ctx"|"add"|"del";text:string;old_no:number|null;new_no:number|null}>;
export type SavedToolDiff=Readonly<{
  path:string;action:"added"|"modified"|"deleted";lines:readonly Line[];
  truncated:boolean;additions:number;deletions:number;
}>;

function object(v:unknown):v is Record<string,unknown>{
  return v!==null&&typeof v==="object"&&!Array.isArray(v);
}
export function positiveId(v:unknown):v is number{
  return typeof v==="number"&&Number.isSafeInteger(v)&&v>0;
}
const count=(v:unknown):v is number=>typeof v==="number"&&Number.isSafeInteger(v)&&v>=0;
const utf8=new TextEncoder();
const controls=/[\x00-\x1f\x7f-\x9f]/u;
const device=/^(?:con|conin\$|conout\$|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/iu;
const trim=(v:string)=>v.replace(/^\p{White_Space}+|\p{White_Space}+$/gu,"");
function pathOf(value:unknown){
  if(typeof value!=="string"||!value||value.length>1024||controls.test(value)||utf8.encode(value).length>1024||
      /[:<>"|?*\ufffd\u202a-\u202e\u2066-\u2069]/u.test(value))return;
  // Only the saved writer's lexical spellings are equivalent. Do not resolve a path or guess its suffix.
  const path=trim(value.replace(/\\/g,"/")).replace(/^(?:\.\/)+/u,"").replace(/\/+/g,"/");
  if(path.split("/").some(x=>!x||x==="."||x===".."||x!==trim(x)||x.endsWith(".")||
      /^\.env|^\.git$|^\.chatcoder$/iu.test(x)||device.test(x)||/~\d+(?:\.|$)/u.test(x)))return;
  return path;
}
export function completedWriteTool(message:MessageOut|undefined){
  if(!message||message.thread_id!==null||message.sender_type!=="agent"||message.msg_type!=="tool_result"||
      !object(message.content)||message.content.ok!==true||message.content.fork_history)return;
  const tool=message.content.tool;
  return tool==="fs_write"||tool==="editor_apply_diff"||tool==="multi_file_edit"?tool:undefined;
}
function targetOf(msg:MessageOut):SavedToolTarget|undefined{
  const tool=completedWriteTool(msg);
  if(!tool||!positiveId(msg.session_id)||!positiveId(msg.turn_id)||!positiveId(msg.id))return;
  const key=msg.content.call_key;
  const stat=msg.content.change_stat;
  const path=object(stat)?pathOf(stat.path):undefined;
  if(typeof key!=="string"||!key||key!==trim(key)||key.length>128||controls.test(key)||
      utf8.encode(key).length>128||!path)return;
  return {session:msg.session_id,turn:msg.turn_id,message:msg.id,callKey:key,path,tool};
}
export function sameSavedToolTarget(a:SavedToolTarget|undefined,b:SavedToolTarget){
  return !!a&&a.session===b.session&&a.turn===b.turn&&a.message===b.message&&a.callKey===b.callKey&&
    a.path===b.path&&a.tool===b.tool;
}
/** History may omit the call row, but a present row must identify this same saved tool. */
export function matchesSavedToolCall(first:MessageOut|undefined,target:SavedToolTarget){
  return !first||first.msg_type==="tool_call"&&first.sender_type==="agent"&&first.thread_id===null&&
    first.session_id===target.session&&first.turn_id===target.turn&&
    first.content?.call_key===target.callKey&&first.content.tool===target.tool;
}
const terminal=new Set(["completed","failed","cancelled","interrupted"]);
export function savedToolTurn(turn:TurnOut,target:SavedToolTarget){
  return turn.id===target.turn&&turn.session_id===target.session&&turn.inherited===false&&
    turn.has_write_records!==false&&terminal.has(turn.status)&&typeof turn.completed_at==="string"&&
    turn.completed_at.trim().length>0;
}

/** Only accepted REST items grant proof. WS rows, context padding and equal ID clones cannot inherit it. */
export function savedToolProof(){
  let accepted=new WeakMap<MessageOut,SavedToolTarget>();
  return {
    note(items:readonly MessageOut[],session:number){
      const counts=new Map<number,number>();
      for(const row of items)if(row?.session_id===session&&positiveId(row.id))counts.set(row.id,(counts.get(row.id)??0)+1);
      for(const row of items){
        if(!row||row.session_id!==session)continue;
        if(counts.get(row.id)!==1){accepted.delete(row);continue;}
        const value=targetOf(row);
        if(value)accepted.set(row,value);
      }
    },
    clear(){accepted=new WeakMap();},
    target(row:MessageOut){
      const stamp=accepted.get(row);
      return stamp&&sameSavedToolTarget(targetOf(row),stamp)?stamp:undefined;
    },
  };
}

export function readSavedToolDiff(payload:unknown,target:SavedToolTarget):SavedToolDiff|undefined{
  if(!object(payload)||payload.basis!=="saved_tool_edit"||payload.version!==1||
      payload.session_id!==target.session||payload.turn_id!==target.turn||payload.message_id!==target.message||
      payload.call_key!==target.callKey||payload.path!==target.path||
      typeof payload.truncated!=="boolean"||!count(payload.additions)||!count(payload.deletions)||
      !Array.isArray(payload.lines)||payload.lines.length>1024)return;
  const {action,additions,deletions,truncated}=payload;
  if(action!=="added"&&action!=="modified"&&action!=="deleted")return;
  if(action==="added"&&deletions!==0||action==="deleted"&&additions!==0)return;
  const lines:Line[]=[];
  let plus=0,minus=0,size=0;
  for(const row of payload.lines){
    if(!object(row)||typeof row.text!=="string"||/[\x00\n\r\x0b\x0c\x1c-\x1e\u0085\u2028\u2029]/u.test(row.text))return;
    if(row.text.length>262_144-size)return;
    size+=utf8.encode(row.text).length;
    if(size>262_144)return;
    const {type,text,old_no,new_no}=row;
    if(type==="ctx"&&positiveId(old_no)&&new_no===null)lines.push({type,text,old_no,new_no});
    else if(type==="add"&&old_no===null&&positiveId(new_no)){lines.push({type,text,old_no,new_no});plus++;}
    else if(type==="del"&&positiveId(old_no)&&new_no===null){lines.push({type,text,old_no,new_no});minus++;}
    else return;
  }
  if(plus>additions||minus>deletions||(!truncated&&(plus!==additions||minus!==deletions))||
      (truncated&&plus+minus===0)||(!plus&&!minus&&lines.length))return;
  return {path:target.path,action,lines,truncated,additions,deletions};
}
