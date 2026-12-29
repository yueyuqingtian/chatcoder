import {computed,ref,shallowReactive,shallowRef,watch,onBeforeUnmount,type ExtractPropTypes} from "vue";
import {api} from "../../../client/src/api/client";
import {writeClipboardText} from "../core/clipboard";
import type {GitStatusOut,GitDiffOut,GitScope} from "../../../client/src/api/client.timelineTypes";
import type {Area,GitPort,Page,Pending,Sync} from "../panels/git/contract";
import {fileGlyph} from "../../../client/src/plugins/fileGlyph";
import {toolProps} from "./link";
import {chooseGitRepository,gitHistoryReads,gitReadLane,gitRepoLease,HISTORY_PAGE} from "../core/gitHistoryRead";

type CommitResult={ok:boolean;output?:string;conflict?:boolean;cancelled?:boolean};
type Task=()=>Promise<CommitResult>;
type Form={title:string;body:string;label:string;run:(value:string,include:boolean)=>Task;
  field?:string;strict?:boolean;check?:string;repo:string};
const terms:Record<string,string>={A:"新增",D:"已删除",R:"重命名",C:"复制",M:"已修改",T:"类型变更",U:"冲突","?":"未跟踪"};
const LABEL={fetch:"抓取",pull:"拉取",push:"推送"};
const SYNC_PHASE:Record<Sync,string>={fetch:"正在抓取远端更新",pull:"正在拉取并合并",push:"正在推送"};
const PHASES:Record<string,string>={connecting:"正在连接",counting:"正在统计对象",compressing:"正在压缩对象",receiving:"正在接收对象",writing:"正在发送对象",resolving:"正在处理差异",cancelled:"正在取消"};
function date(iso:string){
  const d=new Date(iso);if(!Number.isFinite(d.getTime()))return "";
  const pad=(n:number)=>String(n).padStart(2,"0");
  return pad(d.getMonth()+1)+"-"+pad(d.getDate())+" "+pad(d.getHours())+":"+pad(d.getMinutes());
}
function age(iso:string){
  const t=Date.parse(iso);if(!Number.isFinite(t))return "";
  const min=Math.round((Date.now()-t)/60000);
  if(min<1)return "刚刚";if(min<60)return min+" 分钟前";
  const hours=Math.round(min/60);if(hours<24)return hours+" 小时前";
  const days=Math.round(hours/24);return days<30?days+" 天前":date(iso);
}
/** 会话限定的 Git 操作；视图不直接接触 HTTP、命令或宿主凭据。 */
export function useGitInspector(p:Readonly<ExtractPropTypes<typeof toolProps>>, id:number){
  const sid=p.owner.sessionId;
    const state=shallowRef<GitStatusOut>();
    const port:GitPort=shallowReactive<GitPort>({
      space:String(id)+":"+(sid??"none"),view:"changes",setView,state:null,repo:"",repos:[],
      loading:false,busy:null,syncing:null,syncPercent:null,syncWaited:0,cancelPending:false,cancellable:false,
      error:null,notice:null,warn:false,clearNotice,sync,cancel,refresh,
      moreRepos:repos,selectRepo,
      filterOpen:false,showFilter:false,filter:"",setFilter:v=>port.filter=v,
      toggleFilter:()=>{port.filterOpen=!port.filterOpen;if(!port.filterOpen)port.filter="";},
      dirty:0,merging:false,conflicts:[],collapsed:{staged:false,unstaged:false,untracked:false},
      rows:{staged:[],unstaged:[],untracked:[]},select:null,wrap:true,
      toggle:section=>port.collapsed={...port.collapsed,[section]:!port.collapsed[section]},
      toggleWrap:()=>port.wrap=!port.wrap,openDiff,
      openFile:path=>p.launch("files",{path:port.repo?port.repo+"/"+path:path}),
      stage:paths=>run("stage",()=>api.gitStage(id,paths,scope()),"已暂存"),
      unstage:paths=>run("unstage",()=>api.gitUnstage(id,paths,scope()),"已取消暂存"),
      pending,
      resolve:(path,side)=>ask(side==="ours"?"保留当前分支的内容":"保留合入分支的内容",path,"解决冲突",
        ()=>()=>api.gitResolve(id,path,side,scope())),
      abortMerge:()=>ask("中止合并","将放弃这次合并中的冲突解决结果。","中止合并",
        ()=>()=>api.gitMergeAbort(id,scope())),
      message:"",amend:false,staged:0,single:undefined,allowed:false,
      setMessage:v=>port.message=v,setAmend:v=>port.amend=v,submit,
      history:[],historyBusy:false,historyMore:false,openSha:null,detail:null,commitBusy:false,file:null,
      openCommit,closeCommit,loadMore:()=>history(true),copySha:()=>{
        const sha=port.openSha;
        if(sha)void writeClipboardText(sha).then(ok=>{if(ok)p.scope.notify("已复制提交哈希");else port.error="剪贴板不可用。";});
      },openCommitFile,
      branchQuery:"",setBranchQuery:v=>port.branchQuery=v,branches:null,branchBusy:false,checkout,
      addBranch:()=>ask("新建分支","从当前提交创建并切换。","创建",
        value=>()=>api.gitBranch(id,"create",value,{},scope()),{field:"分支名",strict:true}),
      loadBranches:branches,
      stashes:[],stashBusy:false,expanded:null,loadingIndex:null,stashDetail:null,
      refreshStash:stashes,addStash:()=>ask("新建贮藏","贮藏后，已保存的改动会从当前工作区移除。","贮藏",
        (value,include)=>()=>api.gitStashPush(id,{message:value,include_untracked:include},scope()),
        {field:"说明（可选）",check:"包含未跟踪文件"}),
      toggleStash,restore,
      fileGlyph:name=>fileGlyph(name,false,false,15),
      date,ago:age,path:value=>{const n=value.lastIndexOf("/")+1;return {dir:value.slice(0,n),name:value.slice(n)};},
      label:code=>terms[code]??code,body:message=>message.split("\n").slice(1).join("\n").trim(),
      mountDiff:el=>{target.value=el;},
      unmountDiff:el=>{if(target.value===el)target.value=undefined;},
      stashAll:false,openStashFile,patchError:null,retryPatch,commitError:null,
    });
    const modal=shallowRef<Form>(),input=ref(""),checked=ref(false);
    const patch=shallowRef<GitDiffOut>(),target=shallowRef<HTMLElement>(),patchLoading=ref(false);
    const active=()=>!closed&&p.visible&&p.owner.sessionId===sid&&p.owner.projectId===id
      &&p.scope.sessionId===sid&&p.scope.projectId===id;
    let repoReady=false,discoveringRepo=false,repoEpoch=0,rememberedRepo:string|undefined;
    const historyRead=gitHistoryReads(api,id);
    const reads=gitReadLane(()=>active()?{projectId:id,sessionId:sid,repo:port.repo}:null);
    const drafts=new Map<string,{message:string;amend:boolean}>();
    let closed=false,operation="",clock=0;
    function canUseRepo(){return active()&&repoReady&&!discoveringRepo&&port.repos.some(row=>row.rel===port.repo);}
    function scope():GitScope{
      if(!canUseRepo())throw Error("未确认当前仓库，未执行 Git 操作。");
      return {sessionId:sid,repo:port.repo,freshness:"refresh"};
    }
    function writeOwner(){
      return gitRepoLease(()=>canUseRepo()?{projectId:id,sessionId:sid,repo:port.repo,epoch:repoEpoch}:null);
    }
    function clearNotice(){port.error=null;port.notice=null;port.warn=false;}
    function stop(key:string){reads.stop(key);}
    function stopRead(){
      reads.clear();discoveringRepo=false;
      port.loading=port.branchBusy=port.historyBusy=port.commitBusy=port.stashBusy=patchLoading.value=false;
      port.loadingIndex=null;
    }
    function message(e:unknown){
      const raw=e instanceof Error?e.message:"";
      return !raw||/token|password|secret|credential|authorization|:\/\/[^\s]+@/i.test(raw)?
        "Git 操作未完成，请检查仓库和权限。":raw.slice(0,300);
    }
    async function read<T>(key:string,request:(s:GitScope)=>Promise<T>,apply:(res:T)=>void,loading:(value:boolean)=>void,quiet=false){
      if(key!=="repos"&&!repoReady)return;
      const ticket=reads.begin(key);
      if(!ticket)return;
      loading(true);
      try{
        const value=await request(ticket.scope);
        if(ticket.valid())apply(value);
      }catch(e){
        if(!ticket.valid()||quiet)return;
        if(key==="detail")port.commitError=message(e);
        else if(key==="patch")port.patchError=message(e);
        else port.error=message(e);
      }
      finally{if(ticket.finish())loading(false);}
    }
    function repos(refreshCurrent=false){
      if(port.busy||!active())return;
      void read("repos",s=>api.gitRepos(id,s),rows=>{
        if(port.busy)return;
        if(!Array.isArray(rows)||!rows.every(row=>row&&typeof row.rel==="string"))
          throw Error("无法核对工作区仓库。");
        const stored=(key:string)=>{try{return localStorage.getItem(key);}catch{return null;}};
        const projectKey="chatcoder.git.repo."+id;
        const selected=chooseGitRepository(rows,rememberedRepo,sid!=null?stored(projectKey+".s"+sid):null,stored(projectKey));
        const wasReady=repoReady;
        port.repos=rows;
        if(!selected){
          // Keep the inner repo key so a temporary empty discovery cannot re-key its draft to root.
          repoReady=false;resetRepo();
          port.error="当前工作区没有发现 Git 仓库。";
          return;
        }
        const changed=selected.rel!==port.repo;
        if(changed)useRepo(selected.rel);
        repoReady=true;rememberedRepo=selected.rel;
        if(refreshCurrent||changed||!wasReady){
          if(!wasReady)port.error=null;
          refreshContents();
        }
      },loading=>{discoveringRepo=loading;if(!repoReady)port.loading=loading;});
    }
    function status(){
      void read("state",s=>api.gitStatus(id,s),v=>{
        state.value=v;
        port.state=v;port.merging=v.state==="merging";
        port.dirty=v.staged.length+v.unstaged.length+v.untracked.length+v.conflicts.length;
        port.conflicts=v.conflicts;port.staged=v.staged.length;
        port.single=v.staged.length===1?v.staged[0].path:undefined;
        if(port.select&&!v[port.select.section].some(row=>row.path===port.select?.path))clearPatch();
      },v=>port.loading=v);
    }
    watch([state,()=>port.filter,()=>port.filterOpen],()=>{
      const term=port.filter.trim().toLowerCase();
      const group=(section:Area)=>(state.value?.[section]||[]).filter(r=>!term||r.path.toLowerCase().includes(term))
        .map(r=>({path:r.path,code:r.code,section,oldPath:r.old_path}));
      port.rows={staged:group("staged"),unstaged:group("unstaged"),untracked:group("untracked")};
      // 少量改动按需展开；达到旧版阈值便常驻筛选，窗口外的文件仍可找到。
      port.showFilter=port.dirty>=8||port.filterOpen||!!term;
    });
    watch(()=>[port.message,port.amend,port.staged,port.busy,port.state,port.loading,port.conflicts],()=>{
      port.allowed=!!port.message.trim()&&(!!port.staged||port.amend)&&!port.busy&&!!port.state&&!port.conflicts.length&&!port.loading;
    });
    function clearPatch(){stop("patch");patchLoading.value=false;patch.value=undefined;port.select=null;port.file=null;port.stashAll=false;port.patchError=null;}
    function openDiff(section:Area,path:string){
      const hide=port.select?.section===section&&port.select.path===path;
      clearPatch();if(hide)return;
      port.select={section,path};
      void read("patch",s=>api.gitDiff(id,path,section==="staged",s),r=>patch.value=r,v=>patchLoading.value=v);
    }
    function sendPatch(text:string){
      const selection=port.select;
      if(!selection||port.view!=="changes"||!patch.value||patch.value.truncated||patch.value.path!==selection.path)return;
      const staged=selection.section==="staged";
      void run(staged?"unstage-hunk":"stage-hunk",()=>staged?
        api.gitUnstageHunk(id,text,scope()):api.gitStageHunk(id,text,scope()),staged?"已取消暂存块":"已暂存块");
    }
    function history(more=false){
      if(port.view!=="history"||!active()||more&&port.historyBusy)return;
      const skip=more?port.history.length:0;
      void read("history",s=>historyRead.page(skip,s),v=>{
        if(!Array.isArray(v))throw Error("提交历史未确认。");
        port.history=more?[...port.history,...v]:v;port.historyMore=v.length===HISTORY_PAGE;
      },v=>port.historyBusy=v);
    }
    function closeCommit(){stop("detail");clearPatch();port.detail=null;port.openSha=null;port.commitBusy=false;port.commitError=null;}
    function openCommit(sha:string){
      if(!active()||port.view!=="history"||!port.history.some(row=>row.sha===sha))return;
      closeCommit();port.openSha=sha;
      void read("detail",s=>historyRead.commit(sha,s),v=>{
        if(v?.sha!==sha||!Array.isArray(v.files))throw Error("提交详情未确认。");
        port.detail=v;
      },v=>port.commitBusy=v);
    }
    function openCommitFile(path:string){
      if(!active()||port.view!=="history"||!port.openSha||port.detail?.sha!==port.openSha
          ||!port.detail.files.some(file=>file.path===path))return;
      const sha=port.openSha,hide=path===port.file;
      clearPatch();if(hide)return;
      port.file=path;
      void read("patch",s=>historyRead.diff(sha,path,s),v=>{
        if(v?.path!==path&&v?.path!==path.replace(/\\/g,"/"))throw Error("提交文件差异未确认。");
        patch.value=v;
      },v=>patchLoading.value=v);
    }
    function branches(){void read("branches",s=>api.gitBranches(id,s),v=>port.branches=v,v=>port.branchBusy=v);}
    function stashes(){
      clearPatch();stop("stash-detail");port.loadingIndex=null;port.expanded=null;port.stashDetail=null;
      void read("stash",s=>api.gitStashes(id,s),v=>port.stashes=v,v=>port.stashBusy=v);
    }
    function toggleStash(index:number){
      const entry=port.stashes.find(s=>s.index===index);
      if(!entry||!active()||port.view!=="stash")return;
      clearPatch();stop("stash-detail");port.stashDetail=null;
      if(port.expanded===index){port.expanded=null;port.loadingIndex=null;return;}
      port.expanded=index;
      void read("stash-detail",s=>api.gitStashShow(id,index,s,entry.sha,true),v=>{
        if(v?.index!==index||!Array.isArray(v.files))throw Error("请刷新后重新查看贮藏。");
        port.stashDetail=v;
      },v=>port.loadingIndex=v?index:null);
    }
    function openStashFile(path:string|null){
      const entry=port.stashes.find(s=>s.index===port.expanded);
      if(!active()||port.view!=="stash"||!entry||!port.stashDetail)return;
      if(path!==null&&!port.stashDetail.files.some(f=>f.path===path))return;
      const hide=path===null?port.stashAll:port.file===path;
      clearPatch();if(hide)return;
      port.file=path;port.stashAll=path===null;
      if(path===null){
        void read("patch",s=>api.gitStashShow(id,entry.index,s,entry.sha),v=>{
          if(v?.index!==entry.index)throw Error("贮藏已更改，请刷新。");
          patch.value={path:v.ref,text:v.patch||v.stat,truncated:!!v.truncated,binary:false,new:false};
        },v=>patchLoading.value=v);
      }else{
        void read("patch",s=>api.gitStashDiff(id,entry.index,entry.sha,path,s),v=>{
          if(v?.path!==path)throw Error("无法核对该文件差异，请刷新或查看全部差异。");
          patch.value=v;
        },v=>patchLoading.value=v);
      }
    }
    function retryPatch(){
      const {file,select,view}=port;
      clearPatch();
      if(view==="stash")openStashFile(file);
      else if(view==="history"&&file)openCommitFile(file);
      else if(view==="changes"&&select)openDiff(select.section,select.path);
    }
    function resetRepo(){
      repoEpoch++;
      stopRead();closeCommit();modal.value=undefined;
      port.filter=port.branchQuery="";port.history=[];port.historyMore=false;port.branches=null;port.stashes=[];
      port.expanded=null;port.stashDetail=null;port.merging=false;port.dirty=0;
      state.value=undefined;port.state=null;port.conflicts=[];port.staged=0;port.single=undefined;
    }
    function useRepo(repo:string){
      drafts.set(port.repo,{message:port.message,amend:port.amend});
      resetRepo();
      const saved=drafts.get(repo);port.message=saved?.message||"";port.amend=!!saved?.amend;
      port.repo=repo;
    }
    function selectRepo(repo:string){
      if(!active()||!repoReady||repo===port.repo||port.busy||!port.repos.some(r=>r.rel===repo))return;
      rememberedRepo=repo;
      // 只在用户主动选择时记忆，且必须来自本次已发现的仓库；不跨会话覆盖偏好。
      const key="chatcoder.git.repo."+id+(sid==null?"":".s"+sid);
      try{if(repo||sid!=null)localStorage.setItem(key,repo);else localStorage.removeItem(key);}catch{/* 无本地存储不阻断查看。 */}
      useRepo(repo);
      clearNotice();refreshContents();
    }
    function refreshContents(){
      status();setView(port.view);
      // 即使没有打开贮藏页，页签数量也要来自当前仓库；切换或卸载会使旧回执作废。
      if(port.view!=="stash")void read("stash",s=>api.gitStashes(id,s),v=>port.stashes=v,()=>{},true);
    }
    function setView(view:Page){
      if(view!==port.view){stop("branches");port.branchBusy=false;}
      clearPatch();closeCommit();port.view=view;
      if(view!=="history"){stop("history");port.historyBusy=false;}
      if(view!=="stash"){
        stop("stash");stop("stash-detail");port.stashBusy=false;port.loadingIndex=null;
        port.expanded=null;port.stashDetail=null;
      }
      if(view==="history")history();
      if(view==="branches")branches();
      if(view==="stash")stashes();
    }
    function refresh(){
      if(!active()||port.busy)return;
      clearNotice();repos(true);
    }
    function ask(title:string,body:string,label:string,run:Form["run"],extra:Pick<Form,"field"|"check"|"strict">={}){
      if(!canUseRepo()||port.busy)return;
      input.value="";checked.value=false;
      modal.value={title,body,label,run,repo:port.repo,...extra};
    }
    function confirm(){
      const entry=modal.value;
      if(!entry||entry.repo!==port.repo||port.busy||!canUseRepo()||(entry.strict&&!input.value.trim()))return;
      modal.value=undefined;
      void run(entry.label,entry.run(input.value.trim(),checked.value),entry.label+"完成");
    }
    async function run(label:string,task:Task,done:string){
      if(port.busy)return;
      const owner=writeOwner();
      if(!owner)return;
      clearNotice();port.busy=label;
      try{
        const out=await task();
        if(!owner.valid())return;
        if(out.conflict){port.error="存在冲突，请在更改页逐一处理。";port.view="changes";}
        else if(out.cancelled)port.notice="操作已取消。";
        else if(!out.ok)port.error="操作未完成，请检查仓库状态。";
        else port.notice=done;
      }catch(e){if(owner.valid())port.error=message(e);}
      finally{
        if(!closed){port.busy=null;clearPatch();repos(true);}
      }
    }
    function pending(req:Pending){
      switch(req.kind){
        case "discard":{
          const body=[req.label,...req.paths.slice(0,8),...req.untracked.slice(0,8),
            "无法恢复未提交的内容。已暂存的版本会保留。"].join("\n");
          ask("放弃这些更改？",body,"放弃更改",()=>()=>api.gitDiscard(id,req.paths,req.untracked,scope(),true));break;
        }
        case "reset-soft":
          ask("撤销上次提交？","保留工作区和暂存内容。","撤销提交",()=>async()=>{
            const owner=writeOwner();
            if(!owner)throw Error("未确认当前仓库，未执行 Git 操作。");
            const r=await api.gitResetSoft(id,owner.scope);
            if(r.ok&&owner.valid()&&!port.message)port.message=r.message;
            return r;
          });break;
        case "delete-branch":
          ask("删除本地分支？",req.name,"删除分支",()=>()=>api.gitBranch(id,"delete",req.name,{},scope()));break;
        case "stash-drop":restore("drop",req.index);break;
      }
    }
    function restore(op:"drop"|"apply"|"pop",index:number){
      const row=port.stashes.find(s=>s.index===index);
      if(!row)return;
      const label={drop:"删除贮藏",apply:"应用并保留贮藏",pop:"应用并移除贮藏"}[op];
      ask(label+"？",row.ref+" · "+row.message,label,()=>async()=>{
        const owner=writeOwner();
        if(!owner)throw Error("未确认当前仓库，未执行 Git 操作。");
        const fresh=(await api.gitStashes(id,owner.scope)).find(s=>s.index===index);
        if(!owner.valid()||!fresh||!row.sha||fresh.sha!==row.sha)throw Error("贮藏顺序或仓库已变化，请重新确认。");
        if(op==="apply")return api.gitStashApply(id,index,owner.scope);
        if(op==="pop")return api.gitStashPop(id,index,owner.scope);
        return api.gitStashDrop(id,index,owner.scope);
      });
    }
    function checkout(name:string){
      ask("切换分支",name,"切换",(_,stash)=>async()=>{
        const r=await api.gitBranch(id,"checkout",name,stash?{onDirty:"stash"}:{},scope());
        if(r.reason==="dirty")throw Error("仍有未提交的改动，请先提交或贮藏。");
        return r;
      },{check:"如有未提交改动，先贮藏"});
    }
    function cancel(){
      if(!operation||port.cancelPending)return;
      const op=operation;port.cancelPending=true;
      void api.gitSyncCancel(op).then(v=>{
        if(operation===op&&!v.cancelled)port.notice="未能取消，等待同步结果。";
      }).catch(()=>{if(operation===op)port.error="取消失败，等待同步结果。";})
        .finally(()=>{if(operation===op)port.cancelPending=false;});
    }
    async function remote(op:Sync,owner=writeOwner()){
      if(!owner?.valid())throw Error("未确认当前仓库，未执行 Git 操作。");
      const tag=operation=Array.from(crypto.getRandomValues(new Uint8Array(16)),v=>v.toString(16).padStart(2,"0")).join(""),
        began=Date.now();
      port.syncing=SYNC_PHASE[op]+" · 正在连接";port.syncWaited=0;port.syncPercent=null;port.cancellable=true;
      let waiting=false;
      clock=window.setInterval(()=>{
        port.syncWaited=Math.floor((Date.now()-began)/1000);
        if(waiting)return;
        waiting=true;
        void api.gitSyncProgress(tag).then(r=>{
          if(tag===operation){
            port.syncing=SYNC_PHASE[op]+" · "+(PHASES[r.phase??"connecting"]??"正在连接");
            port.syncPercent=r.percent;
          }
        }).catch(()=>{}).finally(()=>waiting=false);
      },900);
      try{return await api.gitSync(id,op,owner.scope,tag);}
      finally{
        operation="";clearInterval(clock);
        port.syncing=null;port.cancellable=false;port.cancelPending=false;
      }
    }
    function sync(op:Sync){
      const label=LABEL[op];
      ask(label+"远端更改？",port.state?.branch??"当前仓库",label,()=>()=>remote(op));
    }
    function submit(push:boolean){
      if(!port.allowed)return;
      const amend=port.amend,value=port.message.trim();
      const work=async()=>{
        const owner=writeOwner();
        if(!owner)throw Error("未确认当前仓库，未执行 Git 操作。");
        const r=await api.gitCommit(id,value,amend,owner.scope);
        if(!r.ok)return r;
        if(!owner.valid()){
          if(push)throw Error("提交完成，当前会话或仓库已改变，未推送。");
          return r;
        }
        if(value===port.message.trim())port.message="";
        port.amend=false;
        if(!push)return r;
        try{
          const result=await remote("push",owner);
          if(!result.ok)throw Error();
          return result;
        }catch{throw Error("提交完成，推送未确认。请先刷新远端状态。");}
      };
      if(amend||push)ask(amend?"修改上次提交？":"提交并推送？",
        [port.repo||"项目根仓库",value,push?"会推送到当前远端分支。":""].filter(Boolean).join("\n"),
        push?"提交并推送":"修改提交",()=>work);
      else void run("commit",work,"提交完成");
    }
    const mode=computed(()=>port.view==="changes"&&port.select&&port.select.section!=="untracked"?
      port.select.section==="staged"?"unstage":"stage":undefined);
    watch(active,v=>{
      if(v){clearNotice();repos(true);}
      else{repoReady=false;modal.value=undefined;resetRepo();}
    },{immediate:true,flush:"sync"});
    onBeforeUnmount(()=>{closed=true;stopRead();operation="";clearInterval(clock);});
  return {port,modal,input,checked,confirm,patch,target,patchLoading,mode,sendPatch};
}
