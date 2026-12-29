import { useCallback,useState } from "react";
import { createPortal } from "react-dom";
import { h } from "vue";
import { api } from "../../api/client";
import { NaiveHost } from "../../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../../frontend/src/theme";
import { Git } from "../../../../frontend/src/panels/git/Git";
import { selectStashPatch } from "../../../../frontend/src/panels/git/stashPatch";
import type { GitPort } from "../../../../frontend/src/panels/git/contract";
import { useGitPanelCommands } from "../../components/panel/GitPanel.Commands";
import { GitPrompts } from "../../components/panel/GitPanel";
import { DiffView, STATE_LABEL, SYNC_LABELS, commitBodyOf, fmtDate, relTime, splitPath, type GitPanelInput } from "../../components/panel/GitPanel.shared";
import { fileGlyph } from "../fileGlyph";

type Commands=ReturnType<typeof useGitPanelCommands>;
const labels:Record<string,string>={
  connecting:"正在连接",counting:"正在统计对象",compressing:"正在压缩对象",receiving:"正在接收对象",
  writing:"正在发送对象",resolving:"正在处理差异",cancelled:"正在取消",
};
function difference(c:Commands,stashFile:string|null){
  const r=c.fromRepository;
  if(r.view==="history"){
    if(!r.commitFile)return null;
    if(r.commitDiffLoading)return <div className="gp-diff-note">读取差异…</div>;
    if(!r.commitDiff)return <div className="gp-diff-note">没有可显示的差异</div>;
    return <DiffView path={r.commitFile} diff={r.commitDiff} wrap={r.wrapDiff}/>;
  }
  if(r.view==="stash"){
    const detail=r.expandedStash==null?null:r.stashDetails[r.expandedStash];
    const diff=detail?.patch?selectStashPatch(detail.patch,stashFile,!!detail.truncated):undefined;
    return diff?<DiffView path={diff.path} wrap={r.wrapDiff} diff={diff}/>:
      <div className="gp-diff-note" role="status">{detail?.truncated?"整份差异已截断，该文件内容不可用":"没有可核实的文件差异"}</div>;
  }
  if(r.view!=="changes"||!r.selected)return null;
  const {path,section}=r.selected;
  if(r.diffLoading)return <div className="gp-diff-note">读取差异…</div>;
  if(!r.diff||r.diff.path!==path)return <div className="gp-diff-note">没有可显示的差异</div>;
  const mode=section==="staged"?"unstage":section==="unstaged"?"stage":undefined;
  return <DiffView path={path} diff={r.diff} wrap={r.wrapDiff} hunkMode={mode} hunkBusy={!!r.busy}
    onHunkAction={mode?patch=>c.handleHunkAction(mode,patch):undefined}/>;
}

type Host=Pick<GitPort,"mountDiff"|"unmountDiff"|"stashAll"|"openStashFile"|"retryPatch">;
function port(c:Commands,projectId:number,host:Host,stashFile:string|null):GitPort{
  const r=c.fromRepository,scope=r.scope;
  const label=SYNC_LABELS[r.busy??""];
  return {
    space:JSON.stringify([projectId,r.effectiveSessionId,r.repo]),view:r.view,setView:r.setView,
    state:r.status,repo:r.repo,repos:r.repos,loading:r.loading,busy:r.busy,
    syncing:label?label+" · "+(labels[r.syncProgress.phase??"connecting"]??"正在连接"):null,
    syncPercent:r.syncProgress.percent,syncWaited:r.syncWaited,cancelPending:r.syncCancelPending,
    cancellable:!!r.activeSyncOpId.current,error:r.error,notice:r.notice,warn:r.noticeTone==="warn",
    clearNotice:()=>{r.setError(null);r.setNotice(null);r.setNoticeTone("info");},
    sync:c.doSync,cancel:c.cancelSync,refresh(){
      void r.refresh(true);void r.refreshStashes(true);void r.fetchRepos(true);
      if(r.view==="branches"||r.branchOpen)void r.refreshBranches(true);
      if(r.view==="history")void r.loadHistory(true,true);
      window.dispatchEvent(new CustomEvent("chatcoder:git-reload",{detail:{projectId,sessionId:r.effectiveSessionId}}));
    },
    moreRepos:()=>void r.fetchRepos(),selectRepo:r.chooseRepo,
    filterOpen:r.filterOpen,showFilter:c.showFilterBox,filter:r.filterQuery,setFilter:r.setFilterQuery,
    toggleFilter(){if(r.filterOpen)r.setFilterQuery("");r.setFilterOpen(!r.filterOpen);},
    dirty:c.dirtyCount,merging:c.merging,conflicts:c.conflictRows,collapsed:r.collapsed,
    rows:{staged:c.filteredStaged,unstaged:c.filteredUnstaged,untracked:c.filteredUntracked},
    select:r.selected,wrap:r.wrapDiff,toggle:c.toggleSection,toggleWrap:()=>r.setWrapDiff(!r.wrapDiff),
    openDiff:c.openDiff,openFile:r.openInFilesPanel,
    compare:r.onCompareFile?((path,staged)=>r.onCompareFile?.(r.repo?r.repo+"/"+path:path,staged)):undefined,
    stage:c.stagePaths,unstage:c.unstagePaths,pending:r.setPending,
    resolve:(path,side)=>void c.run("resolve",async()=>{await api.gitResolve(projectId,path,side,scope);}),
    abortMerge:()=>void c.run("abort",async()=>{await api.gitMergeAbort(projectId,scope);return "已中止合并";}),
    message:r.message,amend:r.amend,staged:c.stagedCount,single:c.stagedRows.length===1?c.stagedRows[0].path:undefined,
    allowed:c.canCommit,setMessage:r.setMessage,setAmend:r.setAmend,submit:push=>push?void c.doCommitAndPush():void c.doCommit(),
    history:r.history,historyBusy:r.historyLoading,historyMore:r.historyMore,openSha:r.openSha,detail:r.commit,
    commitBusy:r.commitLoading,file:r.view==="stash"?stashFile:r.commitFile,openCommit:r.openCommit,closeCommit:r.closeCommit,
    loadMore:()=>void r.loadHistory(false),openCommitFile:r.openCommitFile,
    async copySha(){
      const commit=r.commit;if(!commit)return;
      try{await navigator.clipboard.writeText(commit.sha);r.setNoticeTone("info");r.setNotice("已复制提交哈希 "+commit.short);}
      catch{r.setNoticeTone("warn");r.setNotice("无法写入剪贴板，请手动复制："+commit.sha);}
    },
    branchQuery:r.branchFilter,setBranchQuery:r.setBranchFilter,branches:r.branches,branchBusy:r.branchesLoading,
    checkout:name=>void c.doCheckout(name),addBranch:()=>{r.setNewBranch("");r.setNewBranchOpen(true);},
    loadBranches:()=>void r.refreshBranches(),stashes:r.stashes,stashBusy:r.stashesLoading,expanded:r.expandedStash,
    loadingIndex:r.stashDetailLoading,stashDetail:r.expandedStash==null?null:r.stashDetails[r.expandedStash]??null,
    refreshStash:()=>void r.refreshStashes(),addStash:()=>c.openStashDialog(true),
    toggleStash:c.toggleStashDetail,restore:c.doStashRestore,
    fileGlyph:name=>fileGlyph(name,false,false,15),date:fmtDate,ago:relTime,path:splitPath,label:code=>STATE_LABEL[code]??code,
    body:commitBodyOf,...host,
    commitError:r.openSha&&!r.commitLoading&&!r.commit?r.error:null,
    patchError:r.view==="history"&&r.commitFile&&!r.commitDiffLoading&&!r.commitDiff?r.error:null,
  };
}

/** 高亮差异与受保护确认沿用应用宿主，Vue 仅持有视图数据和绑定当前工作区的有限操作。 */
export function GitPanel(props:GitPanelInput){
  const c=useGitPanelCommands(props);
  const [target,setTarget]=useState<HTMLElement|null>(null);
  const mountDiff=useCallback((node:HTMLElement)=>setTarget(node),[]);
  const unmountDiff=useCallback((node:HTMLElement)=>setTarget(current=>current===node?null:current),[]);
  const r=c.fromRepository;
  // plan-core4-1228：同名文件或同一贮藏下标不能跨仓库、跨会话或刷新复用。
  const detail=r.view==="stash"&&r.expandedStash!=null?r.stashDetails[r.expandedStash]:undefined;
  const scope=JSON.stringify([r.projectId,r.effectiveSessionId,r.repo,r.expandedStash,r.stashes.find(s=>s.index===r.expandedStash)?.sha]);
  const [opened,setOpened]=useState<{scope:string;detail:typeof detail;path:string|null}>();
  const selection=opened?.scope===scope&&opened.detail===detail&&detail?opened:undefined;
  if(r.projectId==null)return <div className="gp-panel"><div className="gp-empty-wrap">先选择一个项目</div></div>;
  const data=port(c,r.projectId,{
    mountDiff,unmountDiff,stashAll:selection?.path===null,
    openStashFile:path=>setOpened(prev=>prev?.scope===scope&&prev.detail===detail&&prev.path===path?undefined:{scope,detail,path}),
    retryPatch:()=>{
      if(r.view==="history"&&r.openSha)void r.openCommit(r.openSha);
      else if(r.view==="stash")void r.refreshStashes(true);
      else void r.refresh(true);
    },
  },selection?.path??null);
  return <>
    <NaiveHost className="wb-git-host" node={h(WorkbenchTheme,null,{default:()=>h(Git,{key:data.space,port:data})})}/>
    {target&&createPortal(difference(c,selection?.path??null),target)}
    <GitPrompts commands={c}/>
  </>;
}
