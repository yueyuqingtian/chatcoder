import type { MessageOut,TurnOut } from "@chatcoder/shared";
import type {MessagePage} from "../../../client/src/api/client";
import {publicMessage} from "./records";

export type ReadingPosition=Readonly<{id:number;offset:number}>;
export type ReadingBookmark=ReadingPosition&Readonly<{turn:number;created:string;role:"user"|"agent"}>;
export type ReadingResume=Readonly<{message:MessageOut;turn:TurnOut;confirm():boolean;undo():boolean}>;
export type ReadingPositionPort=Readonly<{
  window:object;
  identity:string;
  visit:object;
  ready:boolean;
  contains(row:MessageOut):boolean;
  bookmarkReady?:boolean;
  bookmarkIntent?:object;
  containsBookmark?(row:MessageOut):boolean;
  bookmarkTurn?(row:MessageOut):TurnOut|undefined;
  resumeBookmark?(spot:ReadingBookmark,signal:AbortSignal,current:()=>boolean,
    beforeCommit:(receipt:ReadingResume)=>boolean):Promise<ReadingResume|undefined>;
}>;

const limit=20;
const positions=new WeakMap<object,Map<string,ReadingPosition|ReadingBookmark>>();
const positive=(id:unknown):id is number=>typeof id==="number"&&Number.isSafeInteger(id)&&id>0;

function remember(port:ReadingPositionPort,position:ReadingPosition|ReadingBookmark){
  if(!positive(position.id)||!Number.isFinite(position.offset)||Math.abs(position.offset)>262144)return;
  let rows=positions.get(port.window);
  if(!rows)positions.set(port.window,rows=new Map());
  rows.delete(port.identity);
  rows.set(port.identity,"turn" in position?{id:position.id,offset:position.offset,turn:position.turn,created:position.created,role:position.role}:
    {id:position.id,offset:position.offset});
  if(rows.size>limit)rows.delete(rows.keys().next().value!);
}
export function rememberReading(port:ReadingPositionPort,position:ReadingPosition){
  if(port.ready)remember(port,position);
}
const birth=(value:unknown):value is string=>typeof value==="string"&&value.length<=128&&Number.isFinite(Date.parse(value));
export function rememberBookmark(port:ReadingPositionPort,row:MessageOut,turn:TurnOut|undefined,offset:number){
  const created=row.created_at;
  if(!port.bookmarkReady||!port.containsBookmark?.(row)||!positive(row.turn_id)||!birth(created)||
      (row.sender_type!=="user"&&row.sender_type!=="agent")||!readingBookmarkTurn(row,turn))return false;
  remember(port,{id:row.id,offset,turn:row.turn_id,created,role:row.sender_type});
  return true;
}
export function readBookmark(port:ReadingPositionPort):ReadingBookmark|undefined{
  const value=port.bookmarkReady?positions.get(port.window)?.get(port.identity):undefined;
  if(value&&"turn" in value&&positive(value.turn)&&"created" in value&&birth(value.created)&&
      "role" in value&&(value.role==="user"||value.role==="agent")){
    return {id:value.id,offset:value.offset,turn:value.turn,created:value.created,role:value.role};
  }
}
export function recallReading(port:ReadingPositionPort){
  if(!port.ready)return;
  const rows=positions.get(port.window),value=rows?.get(port.identity);
  if(!value||!rows)return;
  rows.delete(port.identity);
  rows.set(port.identity,value);
  return value;
}
export function forgetReading(port:Pick<ReadingPositionPort,"window"|"identity">){
  positions.get(port.window)?.delete(port.identity);
}

/** Only objects from the single accepted initial page, never context or a realtime de-dup replacement. */
export function initialReadingMembership(items:readonly MessageOut[],session:number){
  if(!positive(session)||items.length>100)return;
  const ids=new Set<number>(),members=new WeakSet<MessageOut>();
  for(const row of items){
    if(!row||!positive(row.id)||row.session_id!==session||row.thread_id!==null||ids.has(row.id))return;
    ids.add(row.id);
    if(positive(row.turn_id)&&row.msg_type==="text"&&(row.sender_type==="user"||row.sender_type==="agent"))members.add(row);
  }
  return (row:MessageOut)=>members.has(row);
}
const settled=new Set(["completed","failed","cancelled","interrupted"]);
export function readingTurn(row:MessageOut,turn:TurnOut|undefined){
  return positive(row.turn_id)&&!!turn&&turn.id===row.turn_id&&turn.session_id===row.session_id&&
    turn.inherited===false&&settled.has(turn.status);
}
export function readingBookmarkTurn(row:MessageOut,turn:TurnOut|undefined):turn is TurnOut{
  return !!turn&&readingTurn(row,turn)&&row.thread_id===null&&publicMessage(row)&&!row.content?.fork_history&&
    (row.sender_type==="agent"||row.sender_type==="user"&&turn.user_message_id===row.id);
}
export function matchesBookmark(row:MessageOut,spot:ReadingBookmark,session:number){
  return row.id===spot.id&&row.session_id===session&&row.thread_id===null&&row.turn_id===spot.turn&&
    birth(row.created_at)&&row.created_at===spot.created&&row.msg_type==="text"&&
    (spot.role==="agent"||spot.role==="user")&&row.sender_type===spot.role&&publicMessage(row)&&!row.content?.fork_history;
}
function object(value:unknown):value is Record<string,unknown>{
  return !!value&&typeof value==="object"&&!Array.isArray(value);
}
function mainRow(value:unknown,session:number):value is MessageOut{
  return object(value)&&positive(value.id)&&value.session_id===session&&value.thread_id===null&&
    object(value.content)&&typeof value.sender_type==="string"&&typeof value.msg_type==="string";
}
/** Context can render with the window but never contributes anchor evidence or replaces a raw row. */
export function readBookmarkPage(value:unknown,spot:ReadingBookmark,session:number){
  if(!positive(spot.id)||!positive(spot.turn)||!birth(spot.created)||!positive(session)||!object(value)||
      !Array.isArray(value.items)||value.items.length===0||value.items.length>100||
      !Array.isArray(value.context)||value.context.length>512||
      typeof value.has_before!=="boolean"||typeof value.has_after!=="boolean")return;
  const items:MessageOut[]=[];
  let last=0;
  for(const item of value.items){
    if(!mainRow(item,session)||item.id<=last)return;
    last=item.id;
    items.push(item);
  }
  if(value.before_id!==items[0].id||value.after_id!==last)return;
  const message=items.find(row=>matchesBookmark(row,spot,session));
  if(!message)return;
  const ids=new Set(items.map(row=>row.id)),context:MessageOut[]=[];
  for(const item of value.context){
    if(!mainRow(item,session))return;
    if(!ids.has(item.id)){ids.add(item.id);context.push(item);}
  }
  const page:MessagePage={items,context,before_id:items[0].id,after_id:last,has_before:value.has_before,has_after:value.has_after,
    revision:typeof value.revision==="number"?value.revision:0,boundary_turn_ids:[]};
  return {message,page};
}
export function sameVerifiedTurn(row:MessageOut,current:TurnOut|undefined,proof:TurnOut){
  return !!current&&readingBookmarkTurn(row,current)&&readingBookmarkTurn(row,proof)&&current.status===proof.status&&
    current.user_message_id===proof.user_message_id&&current.started_at===proof.started_at&&current.completed_at===proof.completed_at;
}
const nullablePositive=(value:unknown):boolean=>value===null||positive(value);
const nullableBirth=(value:unknown):boolean=>value===null||birth(value);
function validBookmarkTurnPayload(value:Record<string,unknown>):value is Record<string,unknown>&TurnOut{
  return positive(value.id)&&positive(value.session_id)&&value.inherited===false&&
    "user_message_id" in value&&nullablePositive(value.user_message_id)&&
    "started_at" in value&&nullableBirth(value.started_at)&&
    "completed_at" in value&&nullableBirth(value.completed_at)&&
    typeof value.status==="string"&&settled.has(value.status);
}
export function exactBookmarkTurn(payload:unknown,row:MessageOut){
  if(!Array.isArray(payload)||payload.length!==1||!object(payload[0]))return;
  if(!validBookmarkTurnPayload(payload[0]))return;
  return readingBookmarkTurn(row,payload[0])?payload[0]:undefined;
}
