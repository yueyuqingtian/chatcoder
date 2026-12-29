// plan-core4-1228：协作卡片只借用消息展示能力。每个任务单独配对工具，绝不借主会话权限查编号或执行操作。
import type {MessageOut} from "@chatcoder/shared";
import type {NativeTranscriptModel} from "../../native-stream/types";
import {processBlocks,uniquePendingKeys} from "../../native-stream/processBlocks";
import {split} from "../../native-stream/tools";
import type {Exchange,TeamJob,TeamProcess,TeamRound,TeamTool} from "./team";

function argumentsOf(tool:TeamTool):Record<string,unknown>{
  let value:unknown=tool.args;
  if(typeof value==="string"){
    try{value=JSON.parse(value);}catch{value={text:value};}
  }
  const args=value&&typeof value==="object"&&!Array.isArray(value)?{...value} as Record<string,unknown>:{};
  const path=tool.path||tool.change_stat?.path||tool.files?.[0];
  if(path&&!args.path)args.path=path;
  return args;
}
function outputOf(t:TeamTool){
  const output=typeof t.output==="string"?t.output:t.output==null?"":JSON.stringify(t.output);
  return t.diff&&!output.includes(t.diff)?[output,t.diff].filter(Boolean).join("\n"):output;
}
export function memberProcess(source:TeamProcess,room:number,round:number,active:boolean){
  const owner={session_id:-Math.abs(room),id:round};
  const items:MessageOut[]=[];
  const events:Record<string,Record<string,unknown>>=Object.create(null);
  const append=(id:number,msg_type:string,content:MessageOut["content"])=>items.push({
    id,session_id:owner.session_id,turn_id:owner.id,thread_id:null,sender_id:null,sender_type:"agent",msg_type,content,created_at:null,
  });
  const tools=source.tools??[],used=new Set<number>();
  const emitTool=(i:number)=>{
    const t=tools[i];
    if(!t||used.has(i))return;
    used.add(i);
    const key=`collab-${i}-${t.key||i}`;
    const args=argumentsOf(t);
    const name=t.kind==="write"?"fs_edit":t.kind==="read"?"fs_read":t.kind==="command"?"shell":t.name||"工具";
    const base={call_key:key,tool:name,summary:t.summary||t.name,args,args_preview:JSON.stringify(args)};
    append(i*3+1,"tool_call",base);
    if(active&&(t.state==="running"||t.state==="queued")){events[key]=base;return;}
    const ok=t.ok??t.state==="done";
    const output=outputOf(t);
    append(i*3+2,"tool_result",{...base,ok,output,output_preview:output,change_stat:t.change_stat,
      duration_ms:t.duration_ms??(t.ended&&t.started?Math.max(0,t.ended-t.started):undefined),
      returncode:t.returncode,exit_note:t.exit_note,error:ok?undefined:output||"工具未完成"});
  };
  const steps=source.timeline??[];
  const thoughts=steps.filter(s=>s.kind==="thinking").map(s=>"text" in s?s.text:"");
  const verified=!source.thinking||thoughts.join("")===source.thinking||thoughts.join("\n\n")===source.thinking;
  if(!verified&&source.thinking)append(-1,"thinking",{text:source.thinking});
  for(const [i,step] of steps.entries()){
    if(step.kind==="thinking"&&verified&&step.text)append(-i-1,"thinking",{text:step.text});
    if(step.kind==="tool"&&(!step.key||tools[step.index]?.key===step.key))emitTool(step.index);
  }
  tools.forEach((_,i)=>emitTool(i));
  const model:NativeTranscriptModel={
    sessionId:owner.session_id,messages:items,turns:[],live:"",thinking:"",running:active,runId:round,
    loading:false,embedded:true,more:false,en:false,disabled:true,toolEvents:events,findScope:null,
    onEarlier(){},onAction(){},
  };
  const blocks=processBlocks(items,owner,run=>split(run,model));
  return {model,blocks,pending:active?uniquePendingKeys(items):undefined,tail:items.at(-1)};
}

export type TeamEntry={key:string;seq:number;jobs:TeamJob[];events:Exchange[];live?:TeamJob};
// plan-core4-1228：旧快照缺轮内时钟时保留原阵容次序，交流放在首轮意见和最后汇总之间。
export function orderedTeam(row:TeamRound,events:Exchange[],summaryOnly=false):TeamEntry[]{
  const result:TeamEntry[]=[];
  const groups=new Map<string,TeamEntry>();
  const hasSummary=summaryOnly&&row.jobs.some(j=>j.kind==="summary"&&j.state==="done"&&j.text);
  for(const [i,j] of row.jobs.entries()){
    if(j.state==="queued"&&row.plan?.v2)continue;
    if(j.kind==="exchange")continue;
    if(j.state==="stopped"&&!j.text&&!j.tools?.length&&!j.thinking)continue;
    if(j.kind==="planner"&&row.plan?.steps?.length&&!j.error)continue;
    if(hasSummary&&j.kind!=="summary"&&!j.error&&j.state!=="failed"&&j.state!=="running")continue;
    result.push({key:`job-${j.job_id??i}-${j.attempt??1}`,seq:j.started_seq??j.completed_seq??(j.kind==="summary"?Number.MAX_SAFE_INTEGER:i+1),jobs:[j],events:[]});
  }
  if(!hasSummary){
    for(const e of [...events].filter(e=>e.round_id===row.id).sort((a,b)=>a.seq-b.seq)){
      const key=e.exchange_id||e.event_id;
      const entry=groups.get(key)??{key:"exchange-"+key,seq:e.round_seq??(row.jobs.length+e.seq+1),jobs:[],events:[]};
      if(!groups.has(key)){groups.set(key,entry);result.push(entry);}
      entry.events.push(e);
    }
    for(const j of row.jobs.filter(j=>j.kind==="exchange")){
      const key=j.exchange_id??j.job_id??j.member_id;
      const group=groups.get(key);
      if(group){if(!group.events.some(e=>e.kind!=="requested"))group.live=j;}
      else result.push({key:"exchange-"+key,seq:j.started_seq??row.jobs.length+1,jobs:[],events:[],live:j});
    }
  }
  return result.sort((a,b)=>a.seq-b.seq);
}

export function changedFiles(row?:TeamRound,events:Exchange[]=[]){
  const files=new Set<string>();
  if(!row)return files;
  const add=(path?:string)=>{if(path)files.add(path.replaceAll("\\","/"));};
  const tools=(source?:TeamProcess)=>{
    for(const t of source?.tools??[]){
      if(t.state!=="done"||t.ok===false)continue;
      if(t.change_stat?.path)add(t.change_stat.path);
      if(t.kind==="write"||["fs_edit","fs_write","apply_patch","write_file","edit_file","multi_file_edit","editor_apply_diff"].includes(t.name)){
        t.files?.forEach(add);add(t.path);
        const path=argumentsOf(t).path;
        if(typeof path==="string")add(path);
      }
    }
  };
  for(const j of row.jobs){j.files?.forEach(add);j.file_changes?.forEach(f=>add(f.path));tools(j);}
  events.filter(e=>e.round_id===row.id).forEach(e=>tools(e.process));
  return files;
}
