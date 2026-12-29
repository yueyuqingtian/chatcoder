import {api,type WorkflowProgramOut,type WorkflowFlowOut} from "../../../client/src/api/client";
import {flowTitleOf,nodeStatusView,issuesOf,reviewRoundsOf,reworkCount,KIND_LABEL,KIND_SHORT_LABEL,
  ROUND_OUTCOME_LABEL,ATTEMPT_MODE_LABEL,ATTEMPT_STATUS_LABEL} from "../../../client/src/components/workflow/workflowModel";
import type {WorkflowChoice,Decision} from "../core/workflowControls";
import type {GateDecision} from "../../../client/src/store/workflow.vanilla";
import type {Step} from "../panels/Workflow";
import {reviewLabel,reviewObservation,workbenchGate} from "../core/workflowReview";

export function option(key:string,label:string,onClick:()=>void,variant:WorkflowChoice["variant"]="secondary"):WorkflowChoice{
  return {key,label,onClick,variant};
}
const str=(v:unknown)=>typeof v==="string"?v:"";
const paths=(v:unknown)=>Array.isArray(v)?v.filter(i=>typeof i==="string"):[];

export function decision(snap:WorkflowProgramOut,busy:boolean,decide:(d:GateDecision,label:string)=>void,
    quote:(text:string)=>void,isolated=false,terminalAbort=false){
  const gate=workbenchGate(snap);
  if(!gate)return;
  const {node,flowKey}=gate;
  const raw=node.conflict??{};
  const location=flowTitleOf(snap,node)+" · "+node.title;
  const actions:WorkflowChoice[]=[];
  const token=JSON.stringify([snap.run.id,snap.run.plan_rev,snap.run.last_seq,flowKey,node.id,node.rework_round,snap.run.status,terminalAbort]);
  const view:Decision={title:node.question||"是否继续？",hint:"继续后会执行后续步骤。",compact:false,location,
    busy,token,actions,quote:()=>quote("关于工作流「"+location+"」：")};
  function action(label:string,d:GateDecision,variant:WorkflowChoice["variant"]="primary"){
    actions.push(option(d,label,()=>decide(d,label),variant));
  }
  const humanGate=node.kind==="gate"&&raw.kind==="gate";
  const matchesReviewGate=(n:{kind?:string;conflict?:Record<string,unknown>|null})=>
    n.conflict?.kind==="gate"&&(n.kind==="review"||n.kind==="verify");
  // plan-20261218-v89: 失败终态绝不自行推断可执行动作，仅按服务端明确核对一致的 terminal_gate_actions 展示中止按钮。
  if(snap.run.status==="failed"){
    if(terminalAbort&&humanGate){
      view.badge="仅可中止";
      view.hint="所在工作流已有分支失败。按服务端当前核对结果，仅可显式中止此等待节点；不会推进或合并其他子工作流。";
      action("中止等待节点","abort","danger-ghost");
    }else{
      view.title="工作流已失败（只读）";
      view.badge="只读";
      view.hint="该工作流已处于失败状态且当前无有效的可执行动作回执，仅作只读展示（可刷新核对）。";
    }
    return view;
  }
  if(isolated){
    const allowsDecision=snap.run.status==="waiting_human"||snap.run.status==="running";
    if(raw.kind==="review")view.issues=issuesOf(node);
    if(raw.kind==="scope_violation"||raw.kind==="integration"){
      view.scope={title:raw.kind==="scope_violation"?"涉及文件":"受影响文件",
        paths:paths(raw.paths??raw.files),command:str(raw.command)};
    }
    if(raw.kind==="conflict"){
      view.conflict={path:str(raw.path),base:str(raw.base),current:str(raw.current),pending:str(raw.pending)};
    }
    // 主进程尚未提供可信会话授权，受限档案不能从旧 HTTP 路径发送返工。
    if(humanGate&&allowsDecision)action("继续","approve");
    if(allowsDecision&&(humanGate||(Boolean(node.rework_to)&&matchesReviewGate(node)))){
      action("中止子工作流","abort","danger-ghost");
    }else{
      view.badge="只读";
      view.hint=!allowsDecision
        ?"工作流当前未处于运行或等待确认状态，暂不可提交决定（请先恢复或刷新核对）。"
        :"该节点没有可用的人工决定，请先核对步骤输出。";
    }
    return view;
  }
  switch(raw.kind??(node.kind==="review"?"review":"conflict")){
    case "review":{
      const issues=issuesOf(node),major=issues.filter(it=>it.severity==="blocker"||it.severity==="major").length;
      const stage=raw.stage??"confirm",remaining=node.max_rework!=null?Math.max(0,node.max_rework-node.rework_round):null;
      const target=node.rework_to?(snap.flows.flatMap(f=>f.nodes).find(n=>n.key===node.rework_to)?.title??node.rework_to):"";
      // 标题按旧契约优先显示阻断/重要的问题数；列表与分页仍保留全部条目（包括次要问题）。
      view.badge="待你确认";view.issues=issues;
      view.title=stage==="exhausted"?"返工 "+node.rework_round+" 次后仍未通过":stage==="escalate"?"评估需要你来判断":"评估发现 "+(major||issues.length)+" 个需要修改的问题";
      view.hint=node.rework_to?"嗒嗒会先核实这些问题并给出建议。确认返工后，问题交回「"+target+"」修改，改完由同一个评估者复审。":"这一步没有可返工的实现步骤，可以采纳当前结果继续，或中止这个子工作流。";
      if(node.rework_to)action(stage==="confirm"&&remaining!=null?"返工（剩 "+remaining+" 次）":"再返工一轮","rework");
      action("采纳当前结果","approve",node.rework_to?"secondary":"primary");
      break;}
    case "scope_violation":
      view.title="写入范围外的改动";
      view.scope={title:"涉及文件",paths:paths(raw.paths??raw.files),command:str(raw.command)};
      view.hint="纳入这些文件后才继续核对改动。";
      action("纳入范围并继续","include");
      break;
    case "integration":
      view.title="暂时无法并入主工作区";
      view.hint=node.reason||"处理好本地改动后再试。";
      view.scope={title:"受影响文件",paths:paths(raw.files??raw.paths)};
      action("再试一次","rework");
      break;
    case "gate":action("继续","approve");break;
    case "conflict":
      view.title="两个步骤写入了相同位置";
      view.hint="保留现状会放弃本次写入；重试将以最新内容为准。";
      view.conflict={path:str(raw.path),base:str(raw.base),current:str(raw.current),pending:str(raw.pending)};
      action("保留现有内容","approve");action("再试一次","rework","secondary");
      break;
    default:view.title="这个决定需要更新版本才能处理。";view.hint="未识别的决定类型。";return {unrecognized:view.title};
  }
  action("中止子工作流","abort","danger-ghost");
  return view;
}
export function timeline(snap:WorkflowProgramOut,flow:WorkflowFlowOut,to:(id:number,name:string)=>void){
  const rows=flow.nodes.map((n):Step=>{
    const observed=reviewObservation(n);
    return {
    id:n.id,title:n.title,track:{key:n.key,kind:KIND_SHORT_LABEL[n.kind]??n.kind,kindFull:KIND_LABEL[n.kind]??n.kind,tone:nodeStatusView(n.status).icon,rework:n.rework_round,limit:n.max_rework,to:n.rework_to},state:n.status,status:n.status==="draft"?"未开始":nodeStatusView(n.status).label,
    subtitle:[KIND_LABEL[n.kind]??n.kind,n.role,reworkCount(n)>0?"返工 "+reworkCount(n)+" 轮":""].filter(Boolean).join(" · "),reason:n.status==="waiting_human"?undefined:n.reason,
    observation:observed ? {label:reviewLabel(observed.decision),summary:observed.summary,issues:observed.issues.length}:undefined,
    open:n.agent_id?()=>to(n.agent_id!,n.title):undefined,
    rounds:reviewRoundsOf(n).map(r=>({no:r.round,issues:r.issues.length,failed:r.checks_ok===false,
      outcome:r.outcome,label:ROUND_OUTCOME_LABEL[r.outcome]??r.outcome,summary:r.summary||r.reason,note:r.user_note})),
    tries:n.attempt_no,
    async load(){
      if(!flow.run.package_key)throw Error();
      const result=await api.workflowNodeAttempts(snap.run.id,flow.run.package_key,n.key);
      return result.map(r=>({no:r.attempt_no,status:r.status,
        heading:[ATTEMPT_MODE_LABEL[r.mode]??r.mode,ATTEMPT_STATUS_LABEL[r.status]??r.status].join(" · "),
        date:r.ended_at??r.started_at??"",reason:r.reason}));
    },
    };
  });
  return rows;
}
