import { shallowRef,type ShallowRef } from "vue";
import type { startInspector } from "./controller";

type Inspector=ReturnType<typeof startInspector>;

// plan-20261217-kernel：工作台只读窗口当前贡献，不为搜索命令提前载入清单解析器或整个设置面板。
const entries=new WeakMap<object,ShallowRef<Inspector|undefined>>();
function port(host:object){
  let result=entries.get(host);
  if(!result){result=shallowRef<Inspector>();entries.set(host,result);}
  return result;
}
export function inspectorIn(host:object){return port(host).value;}
export function attachInspector(host:object,instance:Inspector){
  const current=port(host);
  if(current.value||instance.signal.aborted)throw Error("清单检查组件无法装配");
  instance.signal.addEventListener("abort",()=>{if(current.value===instance)current.value=undefined;},{once:true});
  current.value=instance;
}
