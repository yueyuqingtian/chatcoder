/** dsh-v0.3.0-rc.2 的两个根级动作席；模块和槽均为固定映射，不能由清单反向决定。 */
import { WebKernel, type ClientPlugin } from "./slots";
import { inspectDsh } from "./dsh";

export const providers=Object.freeze({
  "sidebar.right.tab.guide.actions":"@deepseek-ai/dsh-client-ui-sidebar-right",
  "sidebar.panellist.actions":"@deepseek-ai/dsh-client-ui-sidebar",
} as const);
type Outlet=keyof typeof providers;
type Release=()=>void;
export interface PinnedAction<Name extends Outlet,T>{
  readonly id:string;
  readonly manifest:unknown;
  readonly factory:()=>{readonly inject:readonly string[];
    apply(ctx:{slots:{
      inject(name:Name,attach:()=>void|Release):Release;
      register(grant:{name:Name;id:string;order?:number;priority?:number},component:T):Release;
    }},config:Readonly<Record<string,never>>):void|Release;
  };
}

/** 清单、ID 和工厂在审核边界快照；绝不按 URL、外部包名或自报字段装载。 */
export function actionLinker<Name extends Outlet,T>(slot:Name,allowed:readonly PinnedAction<Name,T>[]){
  const table=new Map(allowed.map(item=>[item,{
    id:item.id,info:inspectDsh(item.manifest),factory:item.factory,
  }]));
  return (item:PinnedAction<Name,T>):ClientPlugin=>{
    const row=table.get(item);
    if(!row?.id.trim()||row.info.state!=="web")throw new Error("未审核的固定入口");
    const {manifest}=row.info;
    const {inject,external}=manifest.dsh.client;
    if(inject?.length!==1||inject[0]!==providers[slot]||external?.length)
      throw new Error("固定入口缺少正确依赖");
    return {manifest,activate({slots,effect}){
      const action=row.factory();
      if(action.inject.length!==1||action.inject[0]!=="slots")throw new Error("固定入口仅可请求 slots");
      const release=action.apply({slots:{
        inject(name,attach){
          if(name!==slot)throw new Error("越出固定列表");
          return slots.inject(name,attach);
        },
        register({name,id,order,priority},component){
          if(name!==slot||id!==row.id)throw new Error("未审核的固定动作");
          return slots.register({slot:name,id,order,priority,component});
        },
      }},Object.freeze({}));
      if(typeof release==="function")effect(release);
    }};
  };
}
export function actionOutlet<Name extends Outlet,T>(slot:Name,allowed:readonly PinnedAction<Name,T>[]){
  const kernel=new WebKernel({});
  const owner:ClientPlugin={
    manifest:{name:providers[slot],exports:{"./client":"./client.js"},
      dsh:{client:{platform:"web",inject:["slots"]}}},
    activate({slots}){slots.declare(slot,"list");},
  };
  const dispose=kernel.boot([owner,...allowed.map(actionLinker(slot,allowed))]);
  return {
    rows:()=>kernel.slots.resolve(slot).map(row=>({id:row.id,view:row.component as T})),
    subscribe:(fn:Release)=>kernel.slots.subscribeTo(slot,fn),
    dispose,
  };
}
