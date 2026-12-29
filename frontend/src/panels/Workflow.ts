import {h} from "vue";
import HeaderView from "../features/inspector/WorkflowHeader.vue";
import StepsView from "../features/inspector/WorkflowSteps.vue";
export {default as RunList} from "../features/inspector/WorkflowRuns.vue";
import "./workflow.css";
type Choice="open"|"paused"|"all";
export type Badge={label:string;tone:string;variant:string};
export type WorkflowLine={
  id:number;title:string;status:string;badge:Badge;done:number;total:number;
  flows:number;duration:string;time:string;open():void;
};
export type ListView={
  filter:Choice;counts:Record<Choice,number>;setFilter(v:Choice):void;
  length:number;at(index:number):WorkflowLine;
};
export type Header={
  title:string;stats:string;badge:Badge;goal:string;note:string;rationale:string;
  used:number;budget:number;saved:string|null;enabled:boolean;back():void;save():void;
};
export type Round={no:number;issues:number;failed:boolean;outcome:string;label:string;summary:string;note:string};
export type Attempt={no:number;status:string;heading:string;date:string;reason?:string|null};
export type Step={
  id:number;title:string;state:string;status:string;subtitle:string;reason?:string|null;open?():void;
  track?:{key:string;kind:string;kindFull:string;tone:string;rework:number;limit?:number|null;to?:string|null};
  rounds:Round[];tries:number;load():Promise<Attempt[]>;
  observation?:{label:string;summary:string;issues:number};
};

// 保留旧展示扩展的调用协议；真正的视图、键盘和折叠逻辑都在 Vue 模板。
export function detail(v:Header){return [h(HeaderView,{v})];}
export function steps(items:Step[]){return h(StepsView,{items});}
export function starters(_ask:()=>void,_preset:()=>void){
  return [];
}
