/** 同一个 Vue 叶节点承载主、子、置顶和已归档会话。菜单、动画与编辑态沿用宿主。 */
import { useLayoutEffect,useMemo,useRef,useState,useSyncExternalStore } from "react";
import { h } from "vue";
import { SessionLine,type SessionAction,type SessionModel } from "../../../frontend/src/plugins/sessionLine";
import { installGroup } from "../../../frontend/src/core/plugins";
import { glyph,projectColorVar,projectGlyph } from "./rowGlyph";
import { opticalStroke } from "../components/icons";
import { NaiveHost } from "../components/ui/NaiveHost";

const group=installGroup("workbench.session-tree",{line:SessionLine});
if(import.meta.hot)import.meta.hot.dispose(group.dispose);
const controls={pin:glyph("pushpin",13,"pin"),more:glyph("more",14,"more-horizontal"),
  workflow:glyph("partition",12,"workflow"),restore:glyph("undo",14,"rotate-ccw"),
  downStroke:opticalStroke(13),archiveStroke:opticalStroke(14)};

type Props=Omit<SessionModel,"armed">&{
  className:string;project?:{color?:string|null;icon?:string|null};
  action:(name:SessionAction,button?:HTMLElement)=>void;
};
export function SessionLinePort({
  title,tip,current,busy,wait,pinned,menuOpen,time,count,expanded,running,workflow,
  workflowLabel,restore,pinLabel,archiveLabel,archiveTip,moreLabel,className,project,action,
}:Props){
  useSyncExternalStore(group.subscribe,group.version);
  const View=group.get("line")??SessionLine;
  const [armed,setArmed]=useState(false);
  const link=useRef(action);
  useLayoutEffect(()=>{link.current=action;});
  const display=!!project;
  const color=project?.color,icon=project?.icon;
  const paths=useMemo(()=>display
    ? {...controls,project:projectGlyph(icon,14),color:projectColorVar(color)}
    : controls,[icon,color,display]);
  const act=useMemo(()=>((name:SessionAction,button:HTMLElement)=>link.current(name,button)),[]);
  const node=useMemo(()=>h(View,{controls:paths,act,model:{
    title,tip,current,busy,wait,pinned,menuOpen,armed,time,count,expanded,running,workflow,
    workflowLabel,restore,pinLabel,archiveLabel,archiveTip,moreLabel,
  }}),[View,paths,act,title,tip,current,busy,wait,pinned,menuOpen,armed,time,count,expanded,running,
    workflow,workflowLabel,restore,pinLabel,archiveLabel,archiveTip,moreLabel]);
  return <NaiveHost data-renderer="vue" data-actions-armed={armed?"":undefined} node={node}
    className={className} onClick={()=>action("open")}
    onPointerEnter={restore?undefined:()=>setArmed(true)} onPointerLeave={()=>setArmed(false)}
    onPointerCancel={()=>setArmed(false)} />;
}
