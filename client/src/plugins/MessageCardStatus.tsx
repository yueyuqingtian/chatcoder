import { createViews } from "./viewSlots";
import { h,type VNodeChild } from "vue";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { compactFacts, type SummaryFacts } from "../../../frontend/src/design/compactFacts";
import {
  Originals,compact,planHeader,planOpen,requestLabel,requestSource,
  type CompactHeader,type OriginalRows,type PlanHead,
} from "../../../frontend/src/message-cards/Status";

const views = createViews("workbench.message-status", { Originals, compact, compactFacts, planHeader, planOpen, requestLabel, requestSource });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

export const oldStatus=()=>typeof location==="undefined" || new URLSearchParams(location.search).get("legacy")==="1";
function node(draw:()=>VNodeChild,className="wb-card-slot"){
  return <NaiveHost className={className} data-card-renderer="vue" node={h(WorkbenchTheme,null,{default:draw})}/>;
}
export function PlanTitle(p:PlanHead){
  const draw = views.useView("planHeader");
  return node(()=>draw(p),"plan-card-head");
}
export function ReadPlan(p:{path:string;open():void}){
  const draw = views.useView("planOpen");
  return node(()=>draw(p.path,p.open),"plan-card-float");
}
export function CompactTitle(p:CompactHeader){
  const draw = views.useView("compact");
  return node(()=>draw(p));
}
export function CompactWindow(p:OriginalRows){
  const View = views.useView("Originals");
  return node(()=>h(View,{rows:p}));
}
export function CompactFacts(p:SummaryFacts){
  const draw = views.useView("compactFacts");
  return node(()=>draw(p));
}
export function RequestName(p:{tool:string;action:string;queued:number}){
  const draw = views.useView("requestLabel");
  return node(()=>draw(p.tool,p.action,p.queued));
}
export function RequestSource(p:{id:number|null;title:string}){
  const draw = views.useView("requestSource");
  return node(()=>draw(p.id,p.title),"approval-source-line");
}
