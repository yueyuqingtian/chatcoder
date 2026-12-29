import {isCheckpointSummary} from "../core/compactCard";
import type {processBlocks} from "./processBlocks";
import {publicMessage, type Row} from "./records";

type Block=ReturnType<typeof processBlocks>[number];
type Section={key:string;process:boolean;blocks:Block[]};
type WorkSectionOptions={foldPlan?:boolean;foldTail?:boolean};
const saved=new WeakMap<Row,boolean>();
const FOLDABLE_FLAT_TOOL=/^(?:spawn_subagent|resume_subagent|SubAgent|SubAgentAsync|ResumeSubagent|plan_workflow|PlanWorkflow|start_workflow|StartWorkflow|resume_workflow|ResumeWorkflow|request_write_scope|RequestWriteScope|subagent_question|subsession_question)$/;
export function rememberProcess(row:Row,collapsed:boolean){saved.set(row,collapsed);}

function isFoldableFlat(block:Extract<Block,{kind:"tools"}>,dispatch?:ReadonlyMap<string,unknown>){
  if(dispatch?.has(block.key))return true;
  if(!block.groups?.length)return false;
  return block.groups.every(g=>{
    const name=String(g.first?.content?.tool??g.extra?.tool??"");
    return FOLDABLE_FLAT_TOOL.test(name);
  });
}

// plan-mid1-1 / plan-errmsg23：以最后一条正常回复为界，完成轮将思考、工具调用、子代理卡片、压缩行与已定案计划卡按原时序统一折入工作过程。
// 虚拟列表重挂时沿用同一行的折叠选择；待确认计划与运行中/异常轮保持展开可见。
export function workSections(row:Row,blocks:Block[],dispatch?:ReadonlyMap<string,unknown>,opts?:WorkSectionOptions){
  const sections:Section[]=[];
  let report=-1,questions=0,first=-1;
  for(let i=0;i<blocks.length;i++){
    const b=blocks[i];
    if(b.kind==="item"&&b.item.sender_type==="user"){questions++;continue;}
    if(first<0)first=i;
    if(b.kind==="item"&&b.item.sender_type==="agent"&&publicMessage(b.item))report=i;
  }
  const finished=row.turn?.status==="completed"||row.turn?.status==="done";
  const foldPlan=opts?.foldPlan!==false;
  let canCollapse=false,lastProcessKey:string|undefined;
  for(let i=0;i<blocks.length;i++){
    const block=blocks[i];
    const inside=block.kind==="tools"?(!block.flat||isFoldableFlat(block,dispatch)):block.kind==="mixed"||
      isCheckpointSummary(block.item)||
      (block.item.msg_type==="plan"&&foldPlan)||
      (block.item.sender_type==="agent"&&(block.item.msg_type==="thinking"||block.item.content?.thinking===true||
      (report>=0&&publicMessage(block.item))));
    const process=finished&&inside&&(report<0||i<report);
    if(process){canCollapse=true;lastProcessKey=block.key;}
    const prior=sections.at(-1);
    if(prior&&prior.process===process&&i!==first)prior.blocks.push(block);
    else sections.push({key:block.key,process,blocks:[block]});
  }
  if(finished&&(opts?.foldPlan||opts?.foldTail))canCollapse=true;
  return {sections,canCollapse,firstKey:blocks[first]?.key,lastProcessKey,collapsed:canCollapse&&(saved.get(row)??questions<2)};
}
