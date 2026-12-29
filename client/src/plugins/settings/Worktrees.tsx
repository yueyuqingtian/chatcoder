/** 普通工作树操作由 Vue 管理，三方差异解决器仍是既有的 React 专用编辑器。 */
import { lazy, Suspense, useMemo, useState } from "react";
import { h } from "vue";
import { api } from "../../api/client";
import { useChatStore } from "../../store/chat";
import { usePanelStore } from "../../store/panel";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import type { Direction,Tree,WorktreesHost } from "../../../../frontend/src/core/worktrees";
import { cleanupNotice, removalNotice } from "../../../../frontend/src/core/worktreeReceipt";
import { WorktreesView } from "../../../../frontend/src/plugins/worktrees";

const MergeDialog=lazy(()=>import("../../components/worktree/MergeDialog").then(m=>({default:m.MergeDialog})));
type Target={tree:Tree;direction:Direction;reload:()=>void};

function makeHost(merge:WorktreesHost["merge"]):WorktreesHost {
  return {
    merge,
    projects:signal=>api.listProjects(undefined,signal),
    list:api.listWorktrees,
    repos:(id,signal)=>api.listRepoCandidates(id,signal,"refresh"),
    preview:path=>usePanelStore.getState().setPreviewPath(path),
    async create(id,name,branch,repos){
      const result=await api.createWorktreeForProject(id,{name:name||undefined,branch:branch||undefined,repos});
      if(!result.ok)throw Error();
      return {notice:"已创建 "+result.count+" 个工作树。"};
    },
    async drop(id,force){
      const result=await api.deleteWorktreeProject(id,force);
      return {notice:removalNotice(result),detached:result.detached?[id]:[]};
    },
    async clean(){
      const result=await api.cleanupStaleWorktrees();
      return {
        notice:cleanupNotice(result),
        detached:result.stale.map(s=>s.id),
      };
    },
    async refresh(detached=[]){
      const id=useChatStore.getState().currentProjectId;
      if(id!=null&&detached.includes(id))useChatStore.setState({currentProjectId:null,currentSessionId:null});
      await useChatStore.getState().loadBootstrap();
    },
    failed:()=>useChatStore.setState({error:"工作树操作结果待核对，请刷新列表。"}),
  };
}

export default function Worktrees(){
  const [target,setTarget]=useState<Target|null>(null);
  const node=useMemo(()=>{
    const host=makeHost((tree,direction,reload)=>setTarget({tree,direction,reload}));
    return h(WorkbenchTheme,null,{default:()=>h(WorktreesView,{host})});
  },[]);
  return <>
    <NaiveHost node={node} />
    {target&&<Suspense fallback={null}>
      <MergeDialog key={target.tree.id} open worktree={target.tree} direction={target.direction}
        onClose={()=>setTarget(null)} onMerged={()=>{setTarget(null);target.reload();}}/>
    </Suspense>}
  </>;
}
