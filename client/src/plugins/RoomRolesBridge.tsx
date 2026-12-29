import {useMemo,useSyncExternalStore} from "react";
import {createPortal} from "react-dom";
import {h,type VNode} from "vue";
import {Avatar} from "../components/collaboration/Common";
import {agents,type Agent} from "../components/collaboration/model";
import {NaiveHost} from "../components/ui/NaiveHost";
import {WorkbenchTheme} from "../../../frontend/src/theme";
import type {Logos} from "../../../frontend/src/room-roles/shared";
import {symbol} from "./roleProjection";
export {symbol};

export const legacyRoom=()=>typeof location==="undefined"||new URLSearchParams(location.search).get("legacy")==="1";

export function roomNode(render:()=>VNode){
  return <NaiveHost style={{display:"contents"}} node={h(WorkbenchTheme,null,{default:render})}/>;
}

/** 同一份品牌图形由已有宿主绘制，不重复保存图标路径。只在挂载位置变化时刷新门户。 */
type Face={key:string;id:Agent;size:number;el:HTMLElement};
function faceMap(){
  const refs=new Map<string,(el:unknown)=>void>();
  const faces=new Map<string,Face>();
  const listeners=new Set<()=>void>();
  let list:Face[]=[];
  const avatar:Logos["avatar"]=(spot,id,size)=>{
    const agent=agents.find(a=>a===id);
    if(!agent)return h("span");
    const key=JSON.stringify([spot,agent,size]);
    let attach=refs.get(key);
    if(!attach){
      attach=(el:unknown)=>{
        if(el instanceof HTMLElement){
          if(faces.get(key)?.el===el)return;
          faces.set(key,{el,id:agent,key,size});
        }else{
          refs.delete(key);
          if(!faces.delete(key))return;
        }
        list=Array.from(faces.values());
        for(const cb of listeners)cb();
      };
      refs.set(key,attach);
    }
    return h("span",{key,class:"wb-room-face","aria-hidden":"true",ref:attach});
  };
  return {avatar,read:()=>list,subscribe(fn:()=>void){listeners.add(fn);return ()=>{listeners.delete(fn);};}};
}
function Faces({bus}:{bus:ReturnType<typeof faceMap>}){
  const list=useSyncExternalStore(bus.subscribe,bus.read);
  return <>{list.map(f=>createPortal(<Avatar agent={f.id} size={f.size}/>,f.el,f.key))}</>;
}
export function RoomWithLogos({render}:{render:(icons:Logos)=>VNode}){
  const bus=useMemo(faceMap,[]);
  return <>{roomNode(()=>render({symbol,avatar:bus.avatar}))}<Faces bus={bus}/></>;
}
