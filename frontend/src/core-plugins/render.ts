import { shallowReactive, type Component } from "vue";
import { token } from "../kernel/scope";

// plan-20261217-kernel：按入口变更通知 Vue，行和消息增量无需逐项经过插件注册。
export function renderAdapter(){
  const views=shallowReactive(new Map<string,Component>());
  return {
    contribute(id:string,view:Component){
      if(views.has(id))throw Error("重复界面入口 "+id);
      views.set(id,view);
      return ()=>{if(views.get(id)===view)views.delete(id);};
    },
    view(id:string){return views.get(id);},
  };
}
export const renderer=token<ReturnType<typeof renderAdapter>>("core.render");
