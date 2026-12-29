/** plan-20261216：首屏恢复按会话只扫描一次，不给每一轮再遍历历史、任务与旧卡片。 */
import type {MessageOut,TaskOut,TurnOut} from "../api/client";
import type {PlanCardInfo} from "./chat.models";

const planPath = /ai\/chatcoder-plan-[^\s)"'<>]*\.md/i;
const statusMap: Record<string,PlanCardInfo["status"]> = {
  proposed:"awaiting_confirmation",confirmed:"confirmed",done:"confirmed",
  cancelled:"cancelled",superseded:"superseded",
};
type Cards = Record<number,PlanCardInfo>;

export function restoreCards(
  sessionId:number, messages:readonly MessageOut[], turns:readonly TurnOut[], tasks:readonly TaskOut[],
  previous:Cards, pending:number|undefined, timestamp:(value:TurnOut["started_at"])=>number,
):Cards {
  const firstPath=new Map<number,{path:string;msgId:number}>();
  const lastText=new Map<number,number>();
  const firstRequest=new Map<number,TaskOut>();
  for(const m of messages){
    const tid=m.turn_id;
    if(tid==null||m.sender_type==="user"||m.msg_type==="thinking"||(m.content as Record<string,unknown>|undefined)?.thinking===true)continue;
    if(firstPath.has(tid))continue;
    if(m.msg_type==="text"&&(!lastText.has(tid)||m.id>lastText.get(tid)!))lastText.set(tid,m.id);
    const text=m.content?.text;
    if(typeof text!=="string")continue;
    const hit=text.match(planPath);
    // 旧会话用首次汇报而非最后一次执行引用定位。没有路径时保留最大正文编号。
    if(hit)firstPath.set(tid,{path:hit[0],msgId:m.id});
  }
  for(const task of tasks){
    if(task.turn_id!=null&&task.kind==="request"&&!firstRequest.has(task.turn_id))firstRequest.set(task.turn_id,task);
  }

  const recovered:Cards={};
  const owned=new Set<number>();
  const canonical=(id:number)=>"ai/chatcoder-plan-"+sessionId+"-"+id+".md";
  for(const t of turns){
    const found=firstPath.get(t.id);
    if(t.plan_status||t.plan_doc_path)owned.add(t.id);
    const path=t.plan_doc_path||found?.path||
      ((t.status==="awaiting_confirmation"||t.status==="confirmed")?canonical(t.id):null);
    // plan-238-1188：引用旧计划的普通轮不能冒充该计划的来源。
    if(!path||(!owned.has(t.id)&&path!==canonical(t.id)))continue;
    recovered[t.id]={
      turnId:t.id,task:firstRequest.get(t.id)?.title||t.summary||"任务执行计划",planDocPath:path,
      status:(t.plan_status&&statusMap[t.plan_status])||(t.status==="awaiting_confirmation"?"awaiting_confirmation":"confirmed"),
      createdAt:timestamp(t.started_at)||Date.now(),
      anchorMsgId:found?.msgId??lastText.get(t.id)??null,
    };
  }
  for(const [key,card] of Object.entries(previous)){
    const id=Number(key);
    if(!recovered[id]&&(owned.has(id)||card?.planDocPath===canonical(id)||pending===id))recovered[id]=card;
  }
  return !Object.keys(recovered).length&&!Object.keys(previous).length?previous:recovered;
}
