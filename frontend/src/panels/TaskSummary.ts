import type {LoadedReferenceView} from "../core/loadedExtensionReferences";
export {default as TaskSummary} from "../features/inspector/TaskSummaryView.vue";
export type Section="progress"|"subagents"|"extensions";
export type View="overview"|"products"|"collaboration";
export type Kind="plugin"|"skill"|"connector";
export type Tone="failed"|"cancelled"|"paused"|"done"|"pending"|"queued"|"interrupted"|"running";
interface Agent{ id:number; name:string; label:string; tone:Tone; elapsed:string }
interface Step{ key:string; title:string; note:string; status:Tone; agentId?:number|null }
interface Extension{ kind:Kind; name:string; count:number }
export interface SummaryData{
  loading:boolean;
  failed:boolean;
  title:string;
  goal?:{text:string;turns:number};
  pristine:boolean;
  status:{status:Tone; title:string; hint?:string};
  pending:boolean;
  steps:Step[];
  done:number;
  agents:Agent[];
  extensions:Extension[];
  loadedReferences?:LoadedReferenceView;
  files:string[];
  folds:Record<Section,boolean>;
}
export interface SummaryActions{
  fold(id:Section):void;
  confirm(value:boolean):void;
  file(path:string):void;
  openAgent(id:number,name:string):void;
  locate(id:number):void;
  manage(kind:Kind):void;
}
export const tabs:[View,string][]=[["overview","概览"],["products","产物"],["collaboration","协作"]];
export const titles:Record<Kind,string>={skill:"技能",plugin:"插件",connector:"连接器"};
export const statuses:Record<Tone,string>={
  running:"执行中",done:"已完成",failed:"执行失败",paused:"已停止",pending:"等待中",
  queued:"排队中",interrupted:"已中断",cancelled:"已取消",
};
export const toneIcon=(t:Tone)=>t==="done"?"check":t==="running"?"diagnostics":t==="failed"?"about":t==="pending"||t==="queued"?"scheduled":"";
