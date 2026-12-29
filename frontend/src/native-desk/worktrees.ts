import {computed,h,ref,shallowRef,onBeforeUnmount,watch,watchEffect} from "vue";
import {confirmDialog} from "../design/confirmStore";
import {NButton,NCheckbox,NInput,NModal,NSelect} from "naive-ui";
import {api} from "../../../client/src/api/client";
import {baseForFetch,post,PostNotSent} from "../../../client/src/api/client.transport";
import {getCapabilitiesPort} from "../ports/hostPort";
import {WorktreesView} from "../plugins/worktrees";
import {isTreeStatusUnavailable,type Tree,type Direction,type WorktreesHost} from "../core/worktrees";
import {cleanupNotice,removalNotice} from "../core/worktreeReceipt";
import {classifyWorktreeApplyReceipt,prepareWorktreeApply,worktreeApplyDrafts,withWorktreeApplyDraft,
  worktreeApplyDraftText,worktreeApplyLeaseCurrent,worktreeApplySurfaceCurrent,
  type ApplyBlock,type WorktreeApplyLease} from "../core/worktreeApplyIntent";
import {checkedComparison,comparisonCandidates,comparisonRepo,comparisonTickets,readCommittedComparison,
  type ComparisonRequest,type ComparisonView} from "../core/worktreeComparison";
import WorktreeFileComparison from "../features/settings/WorktreeFileComparison.vue";
import WorktreeDirectory from "../features/settings/WorktreeDirectory.vue";
import {directoryOwner,formalWorktreeView,observeDirectoryModal,requestDirectory,sameDirectoryOwner,trustedDirectoryClick,
  type DirectoryEntry,type DirectoryOwner,type DirectoryView,type WorktreeDirectorySource} from "../core/worktreeDirectory";
import {deskPage} from "./contract";

type Snapshot=Awaited<ReturnType<typeof api.worktreeMergePreview>>;
type Change=Snapshot["files"][number];
type Target={tree:Tree;direction:Direction;reload:()=>void};
type PreviewOwner={modal:Target;snapshot:Snapshot;epoch:number;view:number;rel:string};
type ReadContext={owner:PreviewOwner;file:Change;request:ComparisonRequest;treePath:string;parentId:number|null};
type DirectoryLease={origin:WorktreeDirectorySource;owner:DirectoryOwner;originalPath:string};
type ApplyOwner={owner:PreviewOwner;lease:WorktreeApplyLease;project:number|null;parent:number;parentPath:string;
  treePath:string;member:string};
type ApplyHold={modal:Target;kind:"unknown"|"no-commit"};
const applyMessage:Record<ApplyBlock,string>={
  stale:"本次预览不再有效，请明确重新预览后再操作。",
  "no-ticket":"当前只有只读预览，没有可应用的有效票。",
  empty:"该预览没有可应用的文件。",
  unsupported:"本次预览包含无法安全整批应用的文件或路径，未提交。",
  selection:"必须逐个勾选本次预览的全部文件，部分选择不会提交。",
  content:"有空文件、非文本或未解决的冲突标记，未提交。",
  "too-large":"本次合并超过文本或批次大小上限，未提交。",
};
export const NativeWorktrees=deskPage("NativeWorktrees",s=>{
  const target=shallowRef<Target>(),preview=shallowRef<Snapshot>(),repo=ref(""),path=ref("");
  const chosen=ref(new Set<string>()),draft=shallowRef(worktreeApplyDrafts()),error=ref(""),reading=ref(false),saving=ref(false);
  // plan-r0108-1：接入后端已实现的 merge/ai 与 merge/ai-all 冲突建议接口（仅生成可读建议，不绕过安全整批应用契约）。
  const aiBusy=ref<string>(""),aiSummary=ref(""),aiSuggestions=shallowRef<Record<string,{text:string;model?:string}>>({});
  const aiErr=(e:unknown,fallback:string)=>{const m=e instanceof Error&&e.message.trim()?e.message.trim().slice(0,180):"";return m||fallback;};
  const resetAi=()=>{aiBusy.value="";aiSummary.value="";aiSuggestions.value={};};
  let token=0, viewEpoch=0, alive=true, compareInFlight=0;
  const previewOwner=shallowRef<PreviewOwner>();
  const applyOwner=shallowRef<ApplyOwner>(),applyHold=shallowRef<ApplyHold>();
  const applyMount=ref<HTMLElement>();
  let applying:object|undefined,applyExposure:ReturnType<typeof observeDirectoryModal>;
  let applyOverlayEpoch=0;
  watch([()=>s.commands,()=>s.loading],()=>{applyOverlayEpoch++;},{flush:"sync"});
  onBeforeUnmount(()=>{applyExposure?.dispose();applyExposure=undefined;});
  const comparison=shallowRef<ComparisonView>();
  const tickets=comparisonTickets<ReadContext>();
  const directoryLease=shallowRef<DirectoryLease>(),directory=shallowRef<DirectoryView>();
  const directoryMount=ref<HTMLElement>();
  let directoryRequest:AbortController|undefined;
  let directoryExposure:{lease:DirectoryLease;mount:HTMLElement;view:NonNullable<ReturnType<typeof observeDirectoryModal>>}|undefined;
  const knownNative=()=>typeof window!=="undefined"&&
    formalWorktreeView(window.location,getCapabilitiesPort().capabilityLoader);
  const candidates=computed(()=>comparisonCandidates(preview.value,target.value?.direction));
  const readRepo=computed(()=>comparisonRepo(target.value?.tree.repos,repo.value));
  function dismissComparison(){tickets.clear();comparison.value=undefined;}
  function invalidateComparison(){previewOwner.value=undefined;dismissComparison();}
  watch(()=>[s.route,s.settingsTab,s.projectId,s.sessionId,s.profile],()=>{
    ++viewEpoch;invalidateComparison();
  },{flush:"sync"});
  onBeforeUnmount(()=>{alive=false;++token;invalidateComparison();dropDirectory();});

  function dropDirectory(){
    directoryExposure?.view.dispose();directoryExposure=undefined;
    directoryRequest?.abort();directoryRequest=undefined;directoryLease.value=undefined;directory.value=undefined;
  }
  function ownsDirectory(lease:DirectoryLease){
    const exposed=directoryExposure;
    return alive&&!target.value&&directoryLease.value===lease&&path.value===lease.originalPath&&
      document.visibilityState==="visible"&&sameDirectoryOwner(lease.owner,directoryOwner(s,knownNative(),lease.origin))&&
      (!exposed||exposed.lease===lease&&exposed.mount===directoryMount.value&&exposed.view.current());
  }
  function chooseDirectory(lease:DirectoryLease,event:MouseEvent){
    const mount=directoryMount.value;
    if(!mount||!ownsDirectory(lease)||!trustedDirectoryClick(event,mount))return false;
    if(!directoryExposure){
      const view=observeDirectoryModal(mount,()=>{if(directoryLease.value===lease)dropDirectory();});
      if(!view)return false;
      directoryExposure={lease,mount,view};
    }
    return true;
  }
  watchEffect(()=>{
    const lease=directoryLease.value;
    if(lease&&!ownsDirectory(lease))dropDirectory();
  },{flush:"sync"});

  async function loadDirectory(lease:DirectoryLease,trail:readonly string[]){
    if(!directoryExposure||!ownsDirectory(lease)||trail[0]!==lease.owner.root||trail.length>64)return;
    const requested=trail.at(-1);
    if(!requested)return;
    directoryRequest?.abort();
    const controller=new AbortController();
    directoryRequest=controller;
    const reading:DirectoryView={trail:[...trail],phase:"reading",entries:[]};
    directory.value=reading;
    const current=()=>ownsDirectory(lease)&&directoryRequest===controller&&directory.value===reading&&!controller.signal.aborted;
    try{
      const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(10_000)]);
      const entries=await requestDirectory(lease.owner,requested,signal,current,baseForFetch,(url,init)=>fetch(url,init));
      if(current())directory.value=entries?{...reading,phase:"ready",entries}:{...reading,phase:"failed"};
    }catch{
      if(current())directory.value={...reading,phase:"failed"};
    }finally{
      if(directoryRequest===controller)directoryRequest=undefined;
    }
  }
  function openDirectory(pathValue:string,origin?:WorktreeDirectorySource){
    invalidateComparison();dropDirectory();path.value=pathValue;
    if(!origin||origin.tree.path!==pathValue||target.value)return;
    const owner=directoryOwner(s,knownNative(),origin);
    if(owner)directoryLease.value={origin,owner,originalPath:pathValue};
  }
  function directoryPanel(){
    const lease=directoryLease.value,view=directory.value;
    if(!lease||!ownsDirectory(lease))return;
    if(!view)return h(NButton,{size:"small",secondary:true,onClick:(event:MouseEvent)=>{
      if(!directory.value&&chooseDirectory(lease,event))void loadDirectory(lease,[lease.owner.root]);
    }},{default:()=>"浏览此工作树目录"});
    return h(WorktreeDirectory,{view,
      onEnter:(row:DirectoryEntry,ticket:DirectoryView,event:MouseEvent)=>{
        if(ticket===view&&directory.value===view&&view.phase==="ready"&&row.kind==="dir"&&view.entries.includes(row)&&
          chooseDirectory(lease,event))void loadDirectory(lease,[...view.trail,row.path]);
      },
      onUp:(ticket:DirectoryView,event:MouseEvent)=>{
        if(ticket===view&&directory.value===view&&view.phase!=="reading"&&view.trail.length>1&&
          chooseDirectory(lease,event))void loadDirectory(lease,view.trail.slice(0,-1));
      },
      onRetry:(ticket:DirectoryView,event:MouseEvent)=>{
        if(ticket===view&&directory.value===view&&view.phase==="failed"&&
          chooseDirectory(lease,event))void loadDirectory(lease,view.trail);
      },
    });
  }

  function close(){
    invalidateComparison();dropDirectory();resetAi();
    token++;target.value=undefined;path.value="";preview.value=undefined;draft.value=worktreeApplyDrafts();chosen.value.clear();
    applyOwner.value=undefined;applyHold.value=undefined;
  }
  async function load(rel:string){
    const x=target.value;
    if(!x||saving.value)return;
    const request=++token, view=viewEpoch;
    const requestedAt=performance.now(),project=s.projectId,parent=x.tree.parent_project_id,
      parentPath=x.tree.parent_path,treePath=x.tree.path,id=x.tree.id,direction=x.direction;
    const member=comparisonRepo(x.tree.repos,rel);
    invalidateComparison();resetAi();applyOwner.value=undefined;applyHold.value=undefined;
    reading.value=true;error.value="";repo.value=rel;preview.value=undefined;chosen.value.clear();draft.value=worktreeApplyDrafts();
    try{
      const receipt=await api.worktreeMergePreview(x.tree.id,x.direction,rel,true);
      if(token===request){
        preview.value=receipt;
        if(view===viewEpoch){
          const owner:PreviewOwner={modal:x,snapshot:receipt,epoch:request,view,rel};
          previewOwner.value=owner;
          if(member&&parent!=null&&Number.isSafeInteger(parent)&&parent>0&&parent!==id&&parentPath&&treePath){
            applyOwner.value={owner,project,parent,parentPath,treePath,member,
              lease:{id,direction,repo:rel,preview:receipt,requestedAt}};
          }
        }
      }
    }catch{if(token===request)error.value="无法生成合并预览，请检查仓库状态。";}
    finally{if(token===request)reading.value=false;}
  }
  function ownsComparison(ctx:ReadContext){
    const {owner,file,request}=ctx;
    return alive && s.route==="settings" && s.settingsTab==="worktrees" && !path.value &&
      !saving.value && !reading.value && previewOwner.value===owner && target.value===owner.modal &&
      preview.value===owner.snapshot && token===owner.epoch && viewEpoch===owner.view && repo.value===owner.rel &&
      owner.modal.tree.id===request.id && owner.modal.tree.path===ctx.treePath &&
      owner.modal.tree.parent_project_id===ctx.parentId && owner.modal.direction===request.direction &&
      readRepo.value===request.repo && file.path===request.path && file.binary!==true &&
      candidates.value.get(request.path)===file;
  }
  function comparisonContext(file:Change):ReadContext|undefined{
    const owner=previewOwner.value, member=readRepo.value;
    if (!owner || !member || !Number.isSafeInteger(owner.modal.tree.id) || owner.modal.tree.id<1 ||
        candidates.value.get(file.path)!==file) return;
    const ctx:ReadContext={owner,file,treePath:owner.modal.tree.path,parentId:owner.modal.tree.parent_project_id,
      request:{id:owner.modal.tree.id,direction:owner.modal.direction,repo:member,path:file.path}};
    return ownsComparison(ctx)?ctx:undefined;
  }
  async function readComparison(ctx:ReadContext){
    if (!ownsComparison(ctx)) return;
    const {direction,path:requested}=ctx.request;
    if (comparison.value?.path===requested && !["invalid","unavailable","busy"].includes(comparison.value.result.kind))return;
    const ticket=tickets.select(ctx);
    if (compareInFlight>=2){comparison.value={path:requested,direction,result:{kind:"busy"}};return;}
    comparison.value={path:requested,direction,result:{kind:"reading"}};
    const current=()=>tickets.current(ticket)&&ownsComparison(ctx);
    ++compareInFlight;
    try{
      const receipt=await readCommittedComparison(ctx.request,current,post);
      if (current()) comparison.value={path:requested,direction,result:checkedComparison(receipt,ctx.request)};
    }catch{
      if (current()) comparison.value={path:requested,direction,result:{kind:"unavailable"}};
    }finally{
      --compareInFlight;
    }
  }
  function comparisonPanel(){
    const view=comparison.value;
    return view && h(WorktreeFileComparison,{view,onClose:()=>{if(comparison.value===view)dismissComparison();}});
  }
  const heldApply=computed(()=>applyHold.value?.modal===target.value?applyHold.value:undefined);
  function ownsApply(ctx:ApplyOwner){
    const {owner,lease}=ctx,x=owner.modal;
    const roots=s.projects.filter(item=>item.id===ctx.parent);
    return alive&&s.route==="settings"&&s.settingsTab==="worktrees"&&s.commands===false&&!s.loading&&
      !path.value&&s.projectId===ctx.project&&
      !reading.value&&applyOwner.value===ctx&&target.value===x&&previewOwner.value===owner&&
      preview.value===owner.snapshot&&preview.value===lease.preview&&token===owner.epoch&&viewEpoch===owner.view&&
      x.tree.id===lease.id&&x.tree.path===ctx.treePath&&x.tree.parent_project_id===ctx.parent&&
      x.tree.parent_path===ctx.parentPath&&x.direction===lease.direction&&repo.value===owner.rel&&repo.value===lease.repo&&
      roots.length===1&&roots[0].archived===false&&roots[0].is_worktree===false&&roots[0].path===ctx.parentPath&&
      comparisonRepo(x.tree.repos,owner.rel)===ctx.member;
  }
  function currentIntent(ctx:ApplyOwner){
    return prepareWorktreeApply(ctx.lease,chosen.value,draft.value,performance.now(),ownsApply(ctx));
  }
  const readiness=computed(()=>{
    const ctx=applyOwner.value;
    return ctx?currentIntent(ctx).kind:preview.value?"no-ticket":"stale";
  });
  function saveBlocked(){return saving.value||reading.value||!!heldApply.value||readiness.value!=="ready";}
  async function refreshApplyPreview(rel:string){
    if(saving.value)return;
    if(heldApply.value&&!(await confirmDialog({message:"重新预览会明确放弃当前保留的本地原稿，且不是核对上次提交。继续吗？",danger:true})))return;
    void load(rel);
  }
  async function dismissModal(){
    if(saving.value)return;
    if(!path.value&&heldApply.value&&!(await confirmDialog({message:"离开将放弃当前本地原稿，不会撤回任何已提交的操作。继续吗？",danger:true})))return;
    close();
  }
  async function apply(event:MouseEvent){
    const ctx=applyOwner.value,button=event.currentTarget,mount=applyMount.value;
    if(!ctx||heldApply.value||saving.value||!mount||!(button instanceof HTMLElement)||
        !trustedDirectoryClick(event,mount))return;
    const intent=currentIntent(ctx);
    if(intent.kind!=="ready"){error.value=applyMessage[intent.kind];return;}
    const dest=intent.body.direction==="to_main"?"主工作区":"工作树";
    const surface=applyOverlayEpoch;
    if(!(await confirmDialog({message:"将本次预览的全部 "+intent.body.files.length+" 个文件合并至"+dest+"？请先核对差异。"})))return;
    if(!worktreeApplySurfaceCurrent(surface,applyOverlayEpoch,ownsApply(ctx))||
        mount!==applyMount.value||!mount.contains(button))return;
    // The confirmation's own blur is not part of the transport lease. Observe only afterwards.
    const view=observeDirectoryModal(mount,()=>{if(applyExposure===view)applyExposure=undefined;});
    if(!view)return;
    applyExposure=view;
    dismissComparison();
    const ticket={};
    applying=ticket;saving.value=true;error.value="";
    const current=()=>applying===ticket&&worktreeApplySurfaceCurrent(surface,applyOverlayEpoch,ownsApply(ctx))&&
      mount===applyMount.value&&mount.contains(button)&&applyExposure===view&&view.current();
    let dispatched=false;
    try{
      const payload=await post<unknown>("/projects/worktrees/"+intent.id+"/merge/apply",intent.body,()=>{
        if(!worktreeApplyLeaseCurrent(ctx.lease,performance.now(),current())||dispatched)return false;
        dispatched=true;
        // Retire this local one-use ticket before handing it to fetch, including an uncertain or late response.
        applyHold.value={modal:ctx.owner.modal,kind:"unknown"};
        return true;
      });
      if(!current())return;
      const result=classifyWorktreeApplyReceipt(payload,intent);
      if(result.kind==="committed"){
        close();s.notify("已核对提交 "+result.written.length+" 个文件。");ctx.owner.modal.reload();
      }else applyHold.value={modal:ctx.owner.modal,kind:result.kind};
    }catch(failure){
      if(!current())return;
      if(failure instanceof PostNotSent||!dispatched)error.value="当前预览未提交。请重新核对预览和选择。";
      // A dispatched failure leaves the original frozen view and the uncertain-ticket hold intact.
    }finally{
      view.dispose();
      if(applyExposure===view)applyExposure=undefined;
      if(applying===ticket){applying=undefined;saving.value=false;}
    }
  }
  const aiConflicts=computed(()=>(preview.value?.files||[]).filter(f=>f.conflict&&!f.binary&&!f.needs_manual));
  async function suggestFile(f:Change){
    const x=target.value;
    if(!x||saving.value||reading.value||aiBusy.value)return;
    const request=token;
    aiBusy.value=f.path;error.value="";
    try{
      const res=await api.worktreeMergeAi(x.tree.id,f.path,undefined,{direction:x.direction,repo:repo.value});
      if(token!==request)return;
      if(!res.ok||typeof res.suggestion!=="string"){error.value=res.error||"未能生成 AI 合并建议。";return;}
      aiSuggestions.value={...aiSuggestions.value,[f.path]:{text:res.suggestion,model:res.model}};
    }catch(e){if(token===request)error.value=aiErr(e,"生成 AI 合并建议失败。");}
    finally{if(token===request&&aiBusy.value===f.path)aiBusy.value="";}
  }
  async function suggestAll(){
    const x=target.value;
    if(!x||saving.value||reading.value||aiBusy.value||!aiConflicts.value.length)return;
    const request=token;
    aiBusy.value="*";error.value="";aiSummary.value="";
    try{
      const res=await api.worktreeMergeAiAll(x.tree.id,{direction:x.direction,repo:repo.value});
      if(token!==request)return;
      if(!res.ok){error.value=(res as {error?:string}).error||"批量生成 AI 合并建议失败。";return;}
      const next={...aiSuggestions.value};
      const conflictPaths=new Set(aiConflicts.value.map(item=>item.path));
      let count=0;
      for(const [filePath,content] of Object.entries(res.resolved||{})){
        if(conflictPaths.has(filePath)&&typeof content==="string"){next[filePath]={text:content};count++;}
      }
      aiSuggestions.value=next;
      const failed=res.report?.failed??0;
      aiSummary.value=count>0
        ?`AI 已为 ${count} 个冲突文件生成合并建议${failed?`（另有 ${failed} 个失败）`:""}，可展开对应文件复制并在本地工作区应用。`
        :"未能生成冲突建议，请查看单项错误或手工处理。";
    }catch(e){if(token===request)error.value=aiErr(e,"批量生成 AI 合并建议失败。");}
    finally{if(token===request&&aiBusy.value==="*")aiBusy.value="";}
  }
  function file(f:Change){
    const blocked=f.binary||f.needs_manual||f.conflict||f.status!=="deleted"&&f.merged==null;
    const canAi=Boolean(f.conflict&&!f.binary&&!f.needs_manual);
    const suggestion=aiSuggestions.value[f.path];
    const context=comparisonContext(f);
    return h("details",{key:f.path,onToggle:(event:Event)=>{
      const element=event.currentTarget as HTMLDetailsElement;
      if (!element.open && context && ownsComparison(context) && comparison.value?.path===f.path) dismissComparison();
    }},[
      h("summary",[h(NCheckbox,{checked:chosen.value.has(f.path),disabled:!!blocked||saving.value||!!heldApply.value,
        onUpdateChecked:(v:boolean)=>{if(!saving.value&&!heldApply.value&&!blocked){if(v)chosen.value.add(f.path);else chosen.value.delete(f.path);}}},
        {default:()=>f.path})," · "+f.status+(blocked?" · 需手动处理":"")+(suggestion?" · 已生成 AI 建议":"")]),
      f.merged!=null&&h(NInput,{type:"textarea",autosize:{minRows:4,maxRows:16},
        value:worktreeApplyDraftText(draft.value,f.path,f.merged),
        readonly:!!blocked||saving.value||!!heldApply.value,inputProps:{"aria-label":f.path},
        onUpdateValue:(v:string)=>{
          if(!saving.value&&!heldApply.value&&!blocked)draft.value=withWorktreeApplyDraft(draft.value,f.path,v);
        }}),
      f.reason&&h("small",f.reason),
      h("div",{style:{display:"flex",flexWrap:"wrap",gap:"6px",marginTop:"6px"}},[
        context&&h(NButton,{size:"small",secondary:true,
          "aria-label":"对照已提交版本："+f.path,"aria-pressed":comparison.value?.path===f.path,
          onClick:()=>void readComparison(context)},{default:()=>"对照已提交版本"}),
        canAi&&h(NButton,{size:"small",secondary:true,loading:aiBusy.value===f.path,
          disabled:saving.value||reading.value||(Boolean(aiBusy.value)&&aiBusy.value!==f.path),
          onClick:()=>void suggestFile(f)},{default:()=>suggestion?"重新生成 AI 建议":"AI 建议合并"}),
        suggestion&&h(NButton,{size:"small",quaternary:true,
          onClick:()=>void navigator.clipboard.writeText(suggestion.text)
            .then(()=>s.notify("已复制 AI 合并建议")).catch(()=>s.notify("复制失败，请手动选中复制。"))},{default:()=>"复制建议"}),
      ]),
      suggestion&&h("div",{style:{marginTop:"6px"}},[
        h("small",suggestion.model?`AI 合并建议（${suggestion.model}，只读建议）`:"AI 合并建议（只读建议）"),
        h(NInput,{type:"textarea",autosize:{minRows:4,maxRows:16},value:suggestion.text,readonly:true,
          inputProps:{"aria-label":"AI 合并建议："+f.path}}),
      ]),
      comparison.value?.path===f.path&&comparisonPanel(),
    ]);
  }
  const host:WorktreesHost={
    projects:signal=>api.listProjects(undefined,signal),list:api.listWorktrees,
    repos:(id,signal)=>api.listRepoCandidates(id,signal,"refresh"),
    preview:openDirectory,
    merge(tree,direction,reload){
      if(target.value||saving.value)return;
      dropDirectory();target.value={tree,direction,reload};void load(tree.repos?.[0]?.rel||"");
    },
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
      return {notice:cleanupNotice(result),detached:result.stale.map(t=>t.id)};
    },
    async refresh(detached=[]){
      if(s.projectId!=null&&detached.includes(s.projectId))s.newChat();
      await s.reload();
    },
    failed:()=>s.notify("工作树操作结果待核对，请刷新列表。"),
  };
  return ()=>[h(WorktreesView,{host}),
    h(NModal,{show:!!target.value||!!path.value,preset:"card",title:path.value?"工作树路径":"合并预览",
      style:{width:"min(720px,94vw)"},closable:!saving.value,closeOnEsc:!saving.value,maskClosable:!saving.value,
      onUpdateShow:(v:boolean)=>{if(!v)dismissModal();}},{default:()=>path.value?
      h("div",{class:"desk-form",ref:directoryMount},[
        h("code",path.value),h(NButton,{onClick:()=>void navigator.clipboard.writeText(path.value).catch(()=>s.notify("无法复制，请选中路径手动复制。"))},{default:()=>"复制路径"}),
        directoryPanel(),
      ]):
      h("div",{class:"desk-form",ref:applyMount},[
        h("strong",target.value?.tree.name+" · "+(target.value?.direction==="to_main"?"合并到主工作区":"从主工作区更新")),
        target.value?.tree&&isTreeStatusUnavailable(target.value.tree)&&
          h("p",{role:"status"},"当前工作树或成员状态无法核对，暂不能推定工作区干净或与主分支一致；下方合并预览仍以服务端实查为准。"),
        (target.value?.tree.repos?.length||0)>1&&h(NSelect,{value:repo.value,disabled:saving.value,
          options:target.value?.tree.repos?.map(row=>({label:row.status_unavailable?`${row.name}（无法核对状态）`:row.name,value:row.rel})),onUpdateValue:refreshApplyPreview}),
        error.value&&h("p",{role:"alert"},error.value),reading.value&&h("p",{role:"status"},"读取差异…"),
        aiSummary.value&&h("p",{role:"status"},aiSummary.value),
        preview.value&&!preview.value.files.length&&h("p",{role:"status"},"没有需要合并的改动"),
        ...(preview.value?.files.map(file)||[]),
        preview.value?.files.length&&!readRepo.value&&h("p","未能核对当前仓库成员，不能查看已提交的三方版本。"),
        !saving.value&&heldApply.value&&h("p",{role:"status"},heldApply.value.kind==="no-commit"
          ?"服务端确认没有提交。已保留原稿，这张票不会再使用。"
          :"合并结果未知，可能已有写入。已保留原稿，不会重发。请先独立核对目标工作树。"),
        !saving.value&&!heldApply.value&&preview.value?.files.length&&readiness.value!=="ready"&&
          h("p",{role:"status"},applyMessage[readiness.value]),
        h("footer",{class:"desk-tools"},[
          h(NButton,{disabled:saving.value||reading.value||Boolean(aiBusy.value),onClick:()=>refreshApplyPreview(repo.value)},{default:()=>"重新预览"}),
          aiConflicts.value.length>0&&h(NButton,{secondary:true,loading:aiBusy.value==="*",
            disabled:saving.value||reading.value||(Boolean(aiBusy.value)&&aiBusy.value!=="*"),
            onClick:()=>void suggestAll()},{default:()=>`AI 一键建议（${aiConflicts.value.length} 个冲突）`}),
          h(NButton,{type:"primary",disabled:saveBlocked(),onClick:apply},{default:()=>"合并所选文件"}),
        ]),
      ])}),
  ];
});
