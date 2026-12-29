import {normalizeToolName} from "../../../client/src/components/chat/toolLabels";
import {matchSubagentDispatches,subagentIdOf,type TurnItem} from "../../../client/src/components/chat/timeline.shared";
import {extractSubagentRoleArgs,type SubagentRoleArgs} from "../../../client/src/components/chat/subagentRole";
import type {ThreadRow} from "./turnRoster";
import type {processBlocks} from "./processBlocks";
type Blocks=ReturnType<typeof processBlocks>;
/** 用与旧版相同的认领规则：结果 ID 优先，只允许同轮唯一名称兜底。 */
export type DispatchCard={row:ThreadRow;reason:string;failedSpawn:boolean;interactive:boolean;roleArgs:SubagentRoleArgs};
export function threadPlacement(blocks:Blocks,threads:readonly ThreadRow[],settled:boolean,active:boolean,enabled:boolean,inherited:boolean){
  const matched=new Map<string,ThreadRow>(),after=new Map<string,ThreadRow[]>();
  const tail:ThreadRow[]=[];
  const dispatchCards=new Map<string,DispatchCard>();
  if(!enabled)return {matched,after,tail,dispatchCards,tailAnchor:undefined};
  const dispatch:Extract<TurnItem,{kind:"subagent"}>[]=[],keys:string[]=[];
  for(const block of blocks){
    if(block.kind!=="tools"||block.groups.length!==1)continue;
    const span=block.groups[0],msg=span.first;
    const name=normalizeToolName(String(msg?.content?.tool??""));
    if(!msg||!["spawn_subagent","resume_subagent"].includes(name))continue;
    const content=span.reply?.content;
    const data=content?.data as {agent_id?:unknown}|undefined;
    const output=String(content?.output??"");
    const id=Number(data?.agent_id??/^已派发子代理\s*#(\d+)/.exec(output)?.[1]);
    // plan-fix21-1 新服务在 data 中给出身份，旧匹配器只读英文首行。适配副本保留原消息展示。
    const result=span.reply&&content?.ok!==false&&Number.isSafeInteger(id)&&id>0?
      {...span.reply,content:{...content,output:"Subagent #"+id+"\n"+output}}:span.reply;
    dispatch.push({kind:"subagent",msg,result});
    keys.push(block.key);
  }
  const claimed=new Set<number>();
  const cards=threads.map(row=>({agentId:row.agent_id,name:row.name,turnId:row.turn_id,row}));
  for(const [index,card] of matchSubagentDispatches(dispatch,cards)){
    matched.set(keys[index],card.row);claimed.add(card.agentId);
  }
  for(const [i,d] of dispatch.entries()){
    const args=d.msg.content?.args;
    const a=args&&typeof args==="object"?args as Record<string,unknown>:{};
    const rc=d.result?.content,output=typeof rc?.output==="string"?rc.output:"";
    const line=output.trim().split("\n")[0]?.trim()??"";
    const error=rc?.ok===false||/^Error[：:]/i.test(line);
    const reason=error?(line||(typeof rc?.error==="string"?rc.error.trim():"")||"派发失败").replace(/^Error[：:]\s*/i,"").slice(0,200):"";
    const isResume=normalizeToolName(String(d.msg.content?.tool??""))==="resume_subagent";
    const actual=matched.get(keys[i]),id=subagentIdOf(d);
    // 被拒的派发没有线程；不能冒用主代理或凭任务名打开其它会话。
    const row=actual??{agent_id:id??0,name:String(a.task_title??a.name??"")||(id?"子代理 #"+id:"子代理"),status:reason?"failed":inherited?"done":"running",
      turn_id:d.msg.turn_id??null,task_id:null,task_title:null};
    dispatchCards.set(keys[i],{row,reason:actual?"":reason,failedSpawn:!actual&&!!reason&&!isResume,
      interactive:!!actual,roleArgs:extractSubagentRoleArgs(a,output)});
  }
  const start=(b:Blocks[number]):number=>{
    if(b.kind==="item")return b.item.id;
    const g=b.kind==="tools"?b.groups[0]:undefined;
    return (g?.first??g?.reply)?.id??Number(b.key.split(":").at(-1));
  };
  // 运行中由 LiveTail 按时序绘制子代理卡片，不在主行顶部重复兜底。
  if(!active){
    for(const row of threads){
      if(claimed.has(row.agent_id))continue;
      const pivot=row.spawn_message_id;
      const anchor=pivot?blocks.filter(b=>start(b)<=pivot).at(-1):undefined;
      if(anchor){const list=after.get(anchor.key)??[];list.push(row);after.set(anchor.key,list);}
      else if(settled)tail.push(row);
    }
  }
  // 旧版把兜底放在最后一个 AI 项之后，而不是迟到的用户输入之后。
  const ai=blocks.filter(b=>b.kind!=="item"||b.item.sender_type!=="user");
  return {matched,after,tail,dispatchCards,tailAnchor:ai.at(-1)?.key};

}
