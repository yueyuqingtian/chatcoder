/** 展示模型只含路径提示、图形与四种本地操作。单行重绘不重挂全部 Vue 实例。 */
import { useLayoutEffect,useMemo,useRef,useSyncExternalStore } from "react";
import { h } from "vue";
import { ProjectBar,type ProjectBarData,type ProjectBarEvents } from "../../../frontend/src/plugins/projectBar";
import { installGroup } from "../../../frontend/src/core/plugins";
import { glyph,projectGlyph,projectColorVar } from "./rowGlyph";
import { NaiveHost } from "../components/ui/NaiveHost";

const entries=installGroup("workbench.project-tree",{heading:ProjectBar});
if(import.meta.hot)import.meta.hot.dispose(entries.dispose);
const controls={worktree:glyph("branches",12,"git-branch"),add:glyph("plus",12,"plus"),more:glyph("more",13,"more-horizontal")};

type Props=Omit<ProjectBarData,"color"|"icons">&{
  color?:string|null;icon?:string|null;events:ProjectBarEvents;
};
export function ProjectBarPort({
  name,path,branch,worktree,current,menuOpen,count,open,taskLabel,moreLabel,color,icon,events,
}:Props){
  useSyncExternalStore(entries.subscribe,entries.version);
  const View=entries.get("heading")??ProjectBar;
  const link=useRef(events);
  useLayoutEffect(()=>{link.current=events;});
  const actions=useMemo<ProjectBarEvents>(()=>({
    toggle:()=>link.current.toggle(),task:()=>link.current.task(),
    copy:()=>link.current.copy(),menu:button=>link.current.menu(button),
  }),[]);
  const node=useMemo(()=>{
    const project=worktree?glyph("branches",14,"git-branch"):projectGlyph(icon,15);
    return h(View,{events:actions,model:{
      name,path,branch,worktree,current,menuOpen,count,open,taskLabel,moreLabel,
      color:projectColorVar(color),icons:{...controls,project},
    }});
  },[View,actions,name,path,branch,worktree,current,menuOpen,count,open,taskLabel,moreLabel,color,icon]);
  // 保持 .sb-project-group > .sb-project，键盘方向键与跑马灯沿用统一行导航。
  return <NaiveHost className={"sb-project"+(current?" current":"")+(worktree?" is-wt":"")+(menuOpen?" menu-open":"")}
    node={node} data-renderer="vue" onClick={actions.toggle}/>;
}
