/** Readback proof for existing, explicit manual memory actions. No default writer or model behavior. */
type Level="session"|"project"|"global";
type Card={
  id:number; session:number|null; turn:number|null; project:number|null; scope:Level|null;
  text:string; kind:string; candidate:boolean; generated:string|null; expires:string|null; superseded:number|null;
};
type ReadPin={sessionId?:number; projectId?:number; scope?:Level; q?:string};
type Origin={session:number;project:number|null};
export type ManualMemoryRequest={kind:"edit";text:string}|{kind:"move";scope:Level};
export type ManualMemoryIntent={before:Card;request:ManualMemoryRequest;hint?:string};
export type ManualMemoryPlan=ManualMemoryIntent&{origin?:Origin;project:number|null};
export type ManualMemoryCurrent=()=>boolean;

export function createManualMemoryScope(allowed:()=>boolean){
  let epoch=0;
  return {
    invalidate(){++epoch;},
    capture():ManualMemoryCurrent|undefined{
      if(!allowed())return;
      const issued=epoch;
      return ()=>issued===epoch&&allowed();
    },
  };
}

type ManualWriteToken=Readonly<{id:number}>;
export function createManualMemoryLedger(){
  // Per renderer shell, only while a dispatch has not settled. No proof text or owner details.
  const unknown=new Map<number,ManualWriteToken>();
  const max=8;
  return {
    has:(id:number)=>unknown.has(id),
    full:()=>unknown.size>=max,
    reserve(id:number):ManualWriteToken|undefined{
      if(!Number.isSafeInteger(id)||id<1||unknown.has(id)||unknown.size>=max)return;
      const token=Object.freeze({id});
      unknown.set(id,token);
      return token;
    },
    owns:(token:ManualWriteToken)=>unknown.get(token.id)===token,
    release(token:ManualWriteToken){
      if(unknown.get(token.id)===token)unknown.delete(token.id);
    },
  };
}
export type ManualMemoryLedger=ReturnType<typeof createManualMemoryLedger>;
export type ManualMemoryToken=ManualWriteToken;
export type ManualMemoryPort={
  list:(pin:ReadPin,signal:AbortSignal,current:ManualMemoryCurrent)=>Promise<unknown>;
  session:(id:number,signal:AbortSignal,current:ManualMemoryCurrent)=>Promise<unknown>;
  write:(plan:ManualMemoryPlan,current:ManualMemoryCurrent)=>Promise<unknown>;
};

export class ManualMemoryNotSent extends Error {}
const object=(raw:unknown):raw is Record<string,unknown> => !!raw&&typeof raw==="object"&&!Array.isArray(raw);
const id=(raw:unknown):raw is number=>typeof raw==="number"&&Number.isSafeInteger(raw)&&raw>0;
const idOrNull=(raw:unknown):raw is number|null=>raw===null||id(raw);
const stringOrNull=(raw:unknown):raw is string|null=>raw===null||typeof raw==="string";
const scope=(raw:unknown):raw is Level=>raw==="session"||raw==="project"||raw==="global";
function card(raw:unknown):Card|undefined {
  if(!object(raw)||!id(raw.id)||!idOrNull(raw.session_id)||!idOrNull(raw.turn_id)||!idOrNull(raw.project_id)||
    (raw.scope!==null&&!scope(raw.scope))||typeof raw.text!=="string"||typeof raw.kind!=="string"||
    typeof raw.candidate!=="boolean"||!stringOrNull(raw.generated_at)||!stringOrNull(raw.expires_at)||
    (raw.superseded_by!==null&&(typeof raw.superseded_by!=="number"||!Number.isSafeInteger(raw.superseded_by))))return;
  if(raw.scope==="project"&&raw.project_id===null)return;
  return {id:raw.id,session:raw.session_id,turn:raw.turn_id,project:raw.project_id,scope:raw.scope,text:raw.text,
    kind:raw.kind,candidate:raw.candidate,generated:raw.generated_at,expires:raw.expires_at,superseded:raw.superseded_by};
}
type RowEvidence=Card|"absent"|"invalid";
function proofRow(raw:unknown,mid:number):RowEvidence {
  // Both deployed list endpoints cap at 500. Absence is not evidence of no write or deletion.
  if(!Array.isArray(raw)||raw.length>500)return "invalid";
  let match:Card|undefined,seen=false;
  for(const row of raw as unknown[]){
    if(!object(row)||row.id!==mid)continue;
    if(seen)return "invalid";
    seen=true;match=card(row);
  }
  return match??(seen?"invalid":"absent");
}
async function pinnedEvidence(io:ManualMemoryPort,where:ReadPin,mid:number,hint:string|undefined,
  signal:AbortSignal,live:ManualMemoryCurrent):Promise<Card|undefined>{
  if(!live())return;
  if(hint){
    const hinted=proofRow(await io.list({...where,q:hint},signal,live),mid);
    if(!live())return;
    if(hinted!=="absent")return hinted==="invalid"?undefined:hinted;
  }
  const bare=proofRow(await io.list(where,signal,live),mid);
  return live()&&typeof bare!=="string"?bare:undefined;
}
function sameSource(a:Card,b:Card){
  return a.id===b.id&&a.session===b.session&&a.turn===b.turn&&a.generated===b.generated&&
    a.kind===b.kind&&a.superseded===b.superseded;
}
function stillBefore(a:Card,b:Card){
  return sameSource(a,b)&&a.project===b.project&&a.scope===b.scope&&a.text===b.text&&
    a.candidate===b.candidate&&a.expires===b.expires;
}
function pin(owner:Card,target:Level|null,project:number|null):ReadPin{
  return {scope:target??undefined,sessionId:owner.session??undefined,projectId:project??undefined};
}
function origin(raw:unknown,expected:number):Origin|undefined{
  if(object(raw)&&raw.id===expected&&idOrNull(raw.project_id))return {session:expected,project:raw.project_id};
}

export function makeManualMemoryIntent(raw:unknown,request:ManualMemoryRequest,appliedQuery?:string):ManualMemoryIntent|undefined {
  const before=card(raw);
  if(!before)return;
  // This is only a hint from the exact completed on-screen query, never the entry's original or edited body.
  const hint=typeof appliedQuery==="string"&&appliedQuery.length<=1024?appliedQuery.trim()||undefined:undefined;
  if(request.kind==="edit"){
    const text=request.text.trim();
    if(!text||Array.from(text).length>500)return;
    return {before,request:{kind:"edit",text},hint};
  }
  if(!scope(request.scope))return;
  const valid=request.scope==="project"?before.scope===null||before.scope==="session":
    request.scope==="global"?before.scope==="project":before.scope==="project"||before.scope==="global";
  if(!valid||(request.scope!=="global"&&before.session===null))return;
  return {before,request:{kind:"move",scope:request.scope},hint};
}

export async function prepareManualMemory(intent:ManualMemoryIntent,io:ManualMemoryPort,signal:AbortSignal,
  current:ManualMemoryCurrent):Promise<ManualMemoryPlan|undefined>{
  const {before,request}=intent;
  const live=()=>!signal.aborted&&current();
  if(!live())return;
  const source=await pinnedEvidence(io,pin(before,before.scope,before.project),before.id,intent.hint,signal,live);
  if(!live()||!source||!stillBefore(before,source))return;
  if(request.kind==="edit")return {...intent,project:before.project};
  if(request.scope==="global")return {...intent,project:null};
  if(before.session===null)return;
  const owner=origin(await io.session(before.session,signal,live),before.session);
  if(!live()||!owner||(request.scope==="project"&&owner.project===null))return;
  return {...intent,origin:owner,project:request.scope==="project"?owner.project:null};
}

export async function verifyManualMemory(plan:ManualMemoryPlan,io:ManualMemoryPort,signal:AbortSignal,
  current:ManualMemoryCurrent):Promise<boolean>{
  const {before,request,project}=plan;
  const live=()=>!signal.aborted&&current();
  if(!live())return false;
  const afterScope=request.kind==="edit"?before.scope:request.scope;
  const row=await pinnedEvidence(io,pin(before,afterScope,project),before.id,plan.hint,signal,live);
  if(!live()||!row||!sameSource(before,row)||row.scope!==afterScope||row.project!==project||row.candidate!==false)return false;
  if(request.kind==="edit")return row.text===request.text&&row.expires===before.expires;
  if(row.text!==before.text||
    (request.scope==="session"?row.expires===null||!Number.isFinite(Date.parse(row.expires)):row.expires!==null))return false;
  if(request.scope==="global")return true;
  if(!plan.origin)return false;
  const after=origin(await io.session(plan.origin.session,signal,live),plan.origin.session);
  return live()&&!!after&&after.project===plan.origin.project;
}

export function memoryManualAck(raw:unknown){
  return object(raw)&&Object.hasOwn(raw,"ok")&&raw.ok===true;
}
