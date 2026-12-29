/** 只读写工作流所属字段。来自后端的非档位值照实显示，而非四舍五入或按原默认回写。 */
export const workflowDefaults={
  workflow_enabled:true, workflow_confirm_before_start:true, workflow_auto_resume_on_network:false,
  workflow_composition_mode:"runtime" as "runtime"|"presets_only",
  workflow_max_concurrent_global:3, workflow_max_concurrent_per_session:2,
  workflow_max_parallel_nodes_per_flow:2, workflow_default_max_rework:2,
  workflow_require_checks:true, workflow_rework_confirm:true, workflow_token_budget_per_run:0,
  workflow_auto_merge:true, workflow_conflict_policy:"queue" as "queue"|"ask",
  workflow_isolation_default:"shared" as "shared"|"worktree", workflow_hot_files:"",
};
import type { DraftHost } from "./flowPlan";
export type FlowConfig=typeof workflowDefaults;
export type FlowPatch=Partial<FlowConfig>;

export function flowSettings(settings:FlowPatch):FlowConfig{
  const picked={...workflowDefaults};
  for(const key of Object.keys(picked) as (keyof FlowConfig)[]){
    const value=settings[key];
    if(value!==null&&value!==undefined&&typeof value===typeof picked[key]){
      Object.assign(picked,{[key]:value});
    }
  }
  return picked;
}
export function limitChoices(values:number[],current:number,unlimited=false){
  const options=values.map(value=>({value,label:unlimited&&value===0?"不限":String(value),disabled:false}));
  if(!values.includes(current))options.unshift({value:current,label:String(current)+"（自定义）",disabled:true});
  return options;
}
export function budget(raw:string){
  const value=Number(raw);
  return /^\d+$/.test(raw)&&Number.isSafeInteger(value)&&value>=0?value:undefined;
}
export type Template={
  key:string;name:string;description:string;source:"preset"|"user";enabled:boolean;
  plan:Record<string,unknown>;updated_at?:string|null;
};
export function steps(plan:Template["plan"]){
  let count=0;
  if(Array.isArray(plan?.flows))for(const flow of plan.flows)if(Array.isArray(flow?.nodes))count+=flow.nodes.length;
  return count;
}
export type Pool={global:{in_use:number;limit:number};queued:number;programs?:{running:number;paused:number}};
export interface FlowHost{
  get(signal:AbortSignal):Promise<FlowConfig>;
  save(patch:FlowPatch):Promise<void>;
  finish(done:Promise<boolean>):void;
  fail():void;
  pool(signal:AbortSignal):Promise<Pool>;
  templates(signal:AbortSignal):Promise<Template[]>;
  create(name:string):Promise<Template>;
  copy(key:string):Promise<Template>;
  enable(key:string,value:boolean):Promise<unknown>;
  remove(key:string):Promise<{ok:boolean}>;
  draft:DraftHost;
  subagents():void;
}
