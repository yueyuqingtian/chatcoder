import {frames} from "../core-plugins/scheduler";
import { inject, type InjectionKey } from "vue";
import { Scope,token,type Snapshot } from "../kernel/scope";
import { Manager, type Entry } from "../core-plugins/manager";
import { hook,Hooks } from "../core-plugins/hooks";
import { renderer,renderAdapter } from "../core-plugins/render";

export const events=token<Hooks>("core.hooks");
export const viewChanged=hook<Snapshot>("view.changed","broadcast");
export async function boot(){
  const app=new Scope();
  const desktop=app.child("window","main");
  desktop.defer(frames.dispose);
  const manager=new Manager(desktop);
  const base={version:"1.0.0",scope:"window",engineRange:"^1"} as const;
  try{
    await manager.start([
      {manifest:{...base,id:"core.hooks",capabilities:[events]},activate:ctx=>{
        const bus=new Hooks();
        ctx.provide(events,bus);
        // 窗口释放时同步关闭钩子总线，终止滞留调用并阻止新注册。
        return ()=>bus.close();
      }},
      {manifest:{...base,id:"core.render",requires:[{id:"core.hooks",major:1}],capabilities:[renderer]},
        activate:ctx=>ctx.provide(renderer,renderAdapter())},
    ],true);
    let workspace:Scope|undefined,session:Scope|undefined,view:Scope|undefined;
    const select=(project:string,sid:string,route:string)=>{
      if(workspace?.snapshot.key!==project){
        workspace?.close();workspace=desktop.child("workspace",project);session=undefined;
      }
      if(session?.snapshot.key!==sid){
        session?.close();session=workspace.child("session",sid);
      }
      view?.close();view=session.child("view",route);
      // 传入视图取消信号：再次切视图或关闭窗口时，旧视图的广播钩子立刻中止且不泄漏未捕获拒绝。
      void desktop.use(events).emit(viewChanged,view.snapshot,1000,view.signal).catch(()=>{});
      return view;
    };
    const install=async(id:string,entries:readonly Entry[])=>{
      try{await manager.start(entries);}
      catch(err){console.warn("无法激活可选组件",id);throw err;}
    };
    return {manager,select,install,render:desktop.use(renderer),close:()=>app.close()};
  }catch(error){app.close();throw error;}
}
export type Runtime=Awaited<ReturnType<typeof boot>>;
export const runtimeKey:InjectionKey<Runtime>=Symbol("workbench");
export function useRuntime(){
  const app=inject(runtimeKey);
  if(!app)throw Error("工作台尚未就绪");
  return app;
}
