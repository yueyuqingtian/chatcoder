import type { WorkflowNodeOut, WorkflowProgramOut, WorkflowReviewObservation } from "../../../client/src/api/client.timelineTypes";

const object=(x:unknown): x is Record<string,unknown>=>!!x && typeof x==="object" && !Array.isArray(x);
const text=(x:unknown,limit:number)=>typeof x==="string"?x.slice(0,limit):"";
export type ReviewOutcome=WorkflowReviewObservation["decision"];
const outcome=(x:unknown):x is ReviewOutcome=>x==="pass"||x==="rework"||x==="escalate"||x==="unparsed";
const labels:Record<ReviewOutcome,string>={
  pass:"评估者报告通过（仅记录）",
  rework:"建议返工（仅记录）",
  escalate:"建议人工复核（仅记录）",
  unparsed:"未能识别评估结论",
};
export const reviewLabel=(value:ReviewOutcome)=>labels[value];

export function reviewObservation(node: {kind?:unknown;review_observation?:unknown}):WorkflowReviewObservation|null{
  const value=node.review_observation;
  if(node.kind!=="review"||!object(value)||value.disposition!=="observation_only"||
      !outcome(value.decision)||!Array.isArray(value.issues))return null;
  const issues:WorkflowReviewObservation["issues"]=[];
  for(const item of value.issues.slice(0,20)){
    if(!object(item))continue;
    const problem=text(item.problem,500);
    if(!problem.trim())continue;
    const severity=item.severity==="blocker"||item.severity==="major"?item.severity:"minor";
    const line=typeof item.line==="number"&&Number.isSafeInteger(item.line)&&item.line>0?item.line:null;
    issues.push({severity,file:text(item.file,300),line,problem,fix_hint:text(item.fix_hint,500)});
  }
  return {disposition:"observation_only",decision:value.decision,summary:text(value.summary,600),issues};
}

/** The old badge is historical text, never a decision ticket. */
export function readOnlyReviewBadge(node:{kind?:unknown;review_observation?:unknown;verdict?:unknown}){
  const observation=reviewObservation(node);
  if(observation)return {decision:observation.decision,label:reviewLabel(observation.decision)};
  if(node.kind!=="review"||typeof node.verdict!=="string"||!node.verdict.trim())return null;
  return outcome(node.verdict)
    ?{decision:node.verdict,label:reviewLabel(node.verdict)}
    :{decision:"unparsed",label:"历史评估结论未识别"};
}

/** Decision authority remains the persisted waiting_human state, not a verdict result. */
export function workbenchGate(snap:WorkflowProgramOut):{flowKey:string;node:WorkflowNodeOut}|null{
  for(const flow of snap.flows){
    const node=flow.nodes.find(n=>n.status==="waiting_human"&&
      !(n.kind==="review" && n.review_observation?.disposition==="observation_only"));
    if(node)return {flowKey:flow.run.package_key??"",node};
  }
  return null;
}
