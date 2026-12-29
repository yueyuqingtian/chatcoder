/** Export only the displayable, settled historical text from an already proven room page. */
export type RoomExportOwner = Readonly<{room:number;project:number}>;
export const roomExportMaxRounds=200;
export const roomExportMaxBytes=2*1024*1024;

type RecordValue=Record<string,unknown>;
const object=(value:unknown):RecordValue|undefined=>value!==null&&typeof value==="object"&&!Array.isArray(value)
  ? value as RecordValue : undefined;
const id=(value:unknown):value is number=>typeof value==="number"&&Number.isSafeInteger(value)&&value>0;

export function roomExportOwnerMatches(value:unknown,owner:RoomExportOwner){
  const row=object(value);
  // Deployed history endpoints verify room_id in their SQL and omit owner columns.
  // If explicitly carried by an extension, a different owner must not be projected.
  return !!row&&id(owner.room)&&id(owner.project)&&
    (!Object.hasOwn(row,"room_id")||row.room_id===owner.room)&&
    (!Object.hasOwn(row,"project_id")||row.project_id===owner.project);
}

export function roomExportRoundKind(value:unknown):"history"|"live"|"invalid"{
  const row=object(value);
  if(!row||!id(row.id)||typeof row.running!=="boolean"||
    (Object.hasOwn(row,"stopping")&&typeof row.stopping!=="boolean")||
    (row.pending_list!=null&&!Array.isArray(row.pending_list)))return "invalid";
  // The presence of an unresolved decision disqualifies the row; its contents are never read.
  if(row.running||row.stopping===true||row.pending!=null||
    (Array.isArray(row.pending_list)&&row.pending_list.length>0))return "live";
  if(typeof row.prompt!=="string"||typeof row.started!=="number"||!Number.isSafeInteger(row.started)||
    row.started<0||row.started>8_640_000_000_000_000||!Array.isArray(row.jobs))return "invalid";
  let live=false;
  for(const raw of row.jobs){
    const job=object(raw);
    if(!job)return "invalid";
    if(job.state==="running"||job.state==="queued"){live=true;continue;}
    if((job.state!=="done"&&job.state!=="failed"&&job.state!=="stopped"&&!(job.dispatch==="team-v2"&&job.state==="skipped"))||typeof job.text!=="string")return "invalid";
  }
  return live?"live":"history";
}

const member=(agent:unknown,en:boolean)=>agent==="chatcoder"?"ChatCoder":agent==="codex"?"Codex":
  agent==="antigravity"?"Antigravity":(en?"Member":"成员");
const stateLabel=(state:unknown,en:boolean)=>state==="done"?(en?"Completed":"已完成"):
  state==="failed"?(en?"Failed":"失败"):(en?"Stopped":"已停止");

/** Indented Markdown code blocks keep every user-provided line literal. No dynamic headings,
    links, images, HTML, Markdown fences or structured metadata can escape this projection. */
export function formatRoomHistory(owner:RoomExportOwner,rows:readonly unknown[],en=false):string|undefined{
  if(!id(owner.room)||!id(owner.project)||!rows.length||rows.length>roomExportMaxRounds)return;
  const lines:string[]=[];
  let size=0,previous=0;
  function add(...parts:string[]){
    for(const part of parts){
      size+=part.length+1;
      if(size>roomExportMaxBytes)return false;
      lines.push(part);
    }
    return true;
  }
  function literal(text:string){
    if(text.length>roomExportMaxBytes-size)return false;
    const plain=text.replace(/\r\n|[\r\u0085\u2028\u2029]/g,"\n")
      .replace(/[\x00\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g,"");
    return add("", "    "+plain.replace(/\n/g,"\n    "), "");
  }
  add(en?"# Collaboration history":"# 协作历史记录","",
    en?"Room #"+owner.room+" · "+rows.length+" loaded historical rounds":
      "协作 #"+owner.room+" · 已加载历史 "+rows.length+" 轮",
    en?"This file excludes live, queued and unloaded activity.":"不含进行中、队列或尚未载入的内容。","");
  for(const value of rows){
    const row=object(value);
    if(!row||!roomExportOwnerMatches(row,owner)||roomExportRoundKind(row)!=="history"||
      !id(row.id)||row.id<=previous)return;
    previous=row.id;
    const since=row.started as number;
    if(!add((en?"## Round #":"## 轮次 #")+row.id,
      since>0?new Date(since).toISOString():(en?"Time not recorded":"未记录时间"),"",
      en?"### Prompt":"### 任务")
      ||!literal(row.prompt as string))return;
    for(const value of row.jobs as RecordValue[]){
      if(!add("### "+member(value.agent,en)+" · "+stateLabel(value.state,en))
        ||!literal(value.text as string))return;
    }
  }
  const markdown=lines.join("\n");
  if(new TextEncoder().encode(markdown).byteLength>roomExportMaxBytes)return;
  return markdown;
}
