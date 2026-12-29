import type { MemoryEntryOut } from "@chatcoder/shared";
import type { ManualMemoryCurrent, ManualMemoryLedger, ManualMemoryPort } from "./memoryManual";
export type Entry=MemoryEntryOut;
export const scopes=["global","project","session"] as const;
export type Level=typeof scopes[number];
export type Filter=Level|"all";
export type Counts=Record<Filter,number>;
export type Scope={scope?:Level;includeCandidate:boolean;q?:string};
export type MemoryPreference =
  | {kind:"legacy"|"agent"; enabled:boolean}
  | {kind:"unsupported"|"unverified"; enabled?:boolean};
export type MemoryHost={
  read:(signal:AbortSignal)=>Promise<MemoryPreference>;
  write:(enabled:boolean)=>Promise<void>;
  list:(opts:Scope,signal:AbortSignal)=>Promise<Entry[]>;
  totals:(candidate:boolean,signal:AbortSignal)=>Promise<Counts>;
  manual?:ManualMemoryPort;
  manualScope?:()=>ManualMemoryCurrent|undefined;
  manualLedger?:ManualMemoryLedger;
  edit:(id:number,text:string)=>Promise<void>;
  promote:(id:number,level:Level)=>Promise<void>;
  remove:(id:number)=>Promise<void>;
  time:(s?:string|null)=>string;
  notify:()=>void;
};
const object=(value:unknown):value is Record<string,unknown> =>
  !!value&&typeof value==="object"&&!Array.isArray(value);

export function memoryPreference(value:unknown):MemoryPreference{
  if (!object(value)) return {kind:"unverified"};
  const enabled=Object.hasOwn(value,"memory_enabled")&&typeof value.memory_enabled==="boolean" ? value.memory_enabled : undefined;
  if (!Object.hasOwn(value,"memory_runtime"))
    return enabled===undefined ? {kind:"unverified"} : {kind:"legacy",enabled};
  const marker=value.memory_runtime;
  if (object(marker) && marker.version===1 && marker.automatic_generation==="agent_tools" && enabled!==undefined)
    return {kind:"agent",enabled};
  if (object(marker) && Object.hasOwn(marker,"version") && Object.hasOwn(marker,"automatic_generation") &&
      marker.version===1 && marker.automatic_generation==="not_available")
    return {kind:"unsupported",enabled};
  return {kind:"unverified",enabled};
}

export function checkedMemoryPreference(value:unknown,expected:boolean):void{
  if (!object(value) || !Object.hasOwn(value,"memory_enabled") || value.memory_enabled!==expected)
    throw new Error("记忆偏好回执未确认");
}

export const size=30;
export function level(row:Entry):Level {
  return row.scope==="global"||row.scope==="project"?row.scope:"session";
}
export function ordered(list:Entry[]){
  const groups:Record<Level,Entry[]>={global:[],project:[],session:[]};
  for(const row of list)groups[level(row)].push(row);
  return scopes.flatMap(k=>groups[k]);
}
export function memoryGroupStart(page:Entry[],index:number){
  const row=page[index];
  return row && (!index || level(row)!==level(page[index-1])) ? level(row) : undefined;
}
export function options(scope:Filter,candidate:boolean,query:string):Scope{
  return {scope:scope==="all"?undefined:scope,includeCandidate:candidate,q:query.trim()||undefined};
}
export function confirmRows(target:Entry[],fresh:Entry[]){
  const current=new Map(fresh.map(row=>[row.id,row]));
  return target.length>0&&new Set(target.map(row=>row.id)).size===target.length&&target.every(row=>{
    const now=current.get(row.id);
    return now&&row.text===now.text&&row.kind===now.kind&&level(row)===level(now)&&
      row.session_id===now.session_id&&row.project_id===now.project_id&&row.candidate===now.candidate;
  });
}
export function textSize(value:string){return Array.from(value.trim()).length;}
/** 一次只发一条，失败即停；不把已经删除的 ID 当作可重试操作。 */
export async function removeChecked(items:Entry[],remove:MemoryHost["remove"]){
  let count=0;
  for(const item of items){
    try{await remove(item.id);}catch{break;}
    count++;
  }
  return count;
}
