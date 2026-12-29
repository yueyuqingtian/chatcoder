/** 新任务页的专用读端口。只以桥实例为键，标题和动作不进入公用 Frame 或可替换视图的属性。 */
import type { Bridge } from "./host";

export type TaskLink = { id:number; title:string; stamp:number; open():void };
export type ObserveHistory = (show:(links:readonly TaskLink[])=>void)=>()=>void;

const sources=new WeakMap<Bridge,ObserveHistory>();

export function offerHistory(bridge:Bridge,observe:ObserveHistory){
  sources.set(bridge,observe);
  return ()=>{if(sources.get(bridge)===observe)sources.delete(bridge);};
}

export function followHistory(bridge:Bridge,show:Parameters<ObserveHistory>[0]){
  return sources.get(bridge)?.(show);
}
