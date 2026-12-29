import {computed,type ExtractPropTypes,nextTick,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {createWorkflowState} from "../../../client/src/store/workflow.vanilla";
import type {WorkflowProgramOut,WorkflowRunOut} from "../../../client/src/api/client";
import {getCapabilitiesPort} from "../ports/hostPort";
import {currentNote,dependencyLabel,durationText,failedNodeOf,formatTime,isOpenRun,
  estimatedConcurrency,progressOf,roleChain,runStatusView,scopeSummary,subflowCount} from "../../../client/src/components/workflow/workflowModel";
import {workbenchGate} from "../core/workflowReview";
import {
  reconcileTerminalGateText,
  sameTerminalGateTarget,
  singleNodeGateOutcome,
  terminalGateAbortBody,
  terminalGateAbortSuccessText,
  verifiedNonTerminalGateReceipt,
  verifiedTerminalGateAbortReceipt,
  verifiedTerminalGateOffer,
} from "../core/workflowTerminalGate";
import {sameWorkflow,workflowOlder} from "../core/workflowReads";
import {draftIssue} from "../core/workflowDrafts";
import {displayedWorkflowGraph,historyTemplateKey,historyTemplateMode,type HistoryTemplateScope} from "../core/workflowTemplateReadback";
import type {WorkflowLine,Header} from "../panels/Workflow";
import type {ActionMenu,WorkspaceCheck} from "../core/workflowControls";
import type {DraftCatalog,DraftFields} from "../core/workflowDrafts";
import {timeline,decision,option} from "./flowVisual";
import {toolProps} from "./link";
import "./flow.css";
type Filter="open"|"paused"|"all";
type Job=()=>Promise<unknown>;
type Dialog={title:string;label:string;owner:WorkflowRunOut;body:string;job:Job;danger?:boolean;form?:"save"|"adjust"};
export {default as WorkflowInspector} from "../features/inspector/WorkflowWorkspace.vue";
export function useWorkflowSession(p:Readonly<ExtractPropTypes<typeof toolProps>>,parent:number){
    const sid=parent;
    let released=false;
    const owns=(id=parent)=>!released&&p.visible&&parent===id&&p.scope.sessionId===id&&p.owner.projectId===p.scope.projectId;
    const store=createWorkflowState(async(id,text,valid)=>{
      if(!owns(id)||!valid()||!p.scope.adjustWorkflow)return false;
      return p.scope.adjustWorkflow(id,text);
    },owns,p.scope,true);
    const nodeNotice=ref("");
    const s=shallowRef(store.getState()),off=store.subscribe(value=>s.value=value);
    const list=computed(()=>s.value.bySession[parent]??[]);
    const view=computed(()=>{
      const {snapshots,focusId}=s.value;
      const data=focusId?snapshots[focusId]:undefined;
      return data?.run.session_id===sid?data:null;
    });
    const selection=ref<Filter>("open"),templates=ref(false),starting=ref<string|null>(null);
    const name=ref(""),note=ref(""),issue=ref(""),saving=ref(false),templateRevision=ref(0);
    let templateEpoch=0,gateEpoch=0;
    let gateController:AbortController|null=null;
    watch([()=>p.scope.projectId,()=>p.scope.sessionId,()=>p.scope.route,()=>p.scope.panel,
      ()=>p.visible,()=>s.value.focusId],()=>{
      gateEpoch++;
      gateController?.abort();gateController=null;
      if(modal.value){modal.value=undefined;issue.value="";}
    },{flush:"sync"});
    watch([()=>p.scope.projectId,()=>p.scope.sessionId,()=>p.scope.route,()=>p.scope.panel,
      ()=>p.visible,()=>s.value.focusId,()=>p.scope.profile,()=>p.scope.profile?.isolated,
      ()=>p.scope.profile?.checkModels],()=>{templateEpoch++;nodeNotice.value="";},{flush:"sync"});
    const modal=shallowRef<Dialog>();
    const container=ref<HTMLElement>();
    const stale="该工作流已更新，请刷新后核对。";
    const blocked=computed(()=>!!(saving.value||starting.value||s.value.localChanges||s.value.drift||
      s.value.focusId&&s.value.busy[s.value.focusId]));
    const back=()=>{
      nodeNotice.value="";templates.value=false;modal.value=undefined;s.value.focus(null);
      void nextTick(()=>container.value?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus());
    };
    function choose(id:number){
      if(!owns()||blocked.value||!list.value.some(r=>r.id===id))return;
      nodeNotice.value="";s.value.clearError();s.value.focus(id);
      void s.value.loadProgram(id,true,parent);
    }
    let handled=0;
    watch([()=>p.request,()=>p.visible,list],()=>{
      const req=p.request;
      if(!req?.run||req.sequence===handled||!p.visible||!list.value.some(r=>r.id===req.run))return;
      handled=req.sequence;
      if(blocked.value){p.scope.notify("当前工作流尚有未完成的操作，请处理后再切换");return;}
      choose(req.run);
    },{immediate:true});
    function refresh(){
      if(!owns())return;
      nodeNotice.value="";
      const id=s.value.focusId;
      void s.value.loadSession(parent,true);
      if(id)void s.value.loadProgram(id,true,parent);
    }
    const unsubscribe=p.scope.onSession?.((event,data)=>{
      if(!owns()||data.session_id!=null&&data.session_id!==parent)return;
      if(event==="sync.response"){
        if(data.reset_required===true)refresh();
        return;
      }
      if(!event.startsWith("workflow."))return;
      const key=data.run_id;
      if(typeof key==="number"&&list.value.some(r=>r.id===key)){
        if(s.value.focusId===key)s.value.applyEvent({...data});
        else void s.value.loadSession(parent,true);
      }else void s.value.loadSession(parent,true);
    });
    onBeforeUnmount(()=>{released=true;++gateEpoch;gateController?.abort();gateController=null;stopTemplateObserve();off();unsubscribe?.();});
    watch(()=>p.visible,v=>{
      if(v)refresh();
      else{
        modal.value=undefined;templates.value=false;
        s.value.cancelLocalChanges();s.value.cancelDrift();s.value.closeDriftDiff();
      }
    },{immediate:true});
    watch(()=>s.value.focusId,()=>{if(container.value)container.value.scrollTop=0;});
    const lists=computed(()=>{
      const all=list.value,open=all.filter(isOpenRun),paused=all.filter(r=>r.status==="paused");
      const filter=selection.value,data={all,open,paused}[filter];
      return {filter,counts:{all:all.length,open:open.length,paused:paused.length},
        setFilter:(v:Filter)=>selection.value=v,length:data.length,
        at(index:number):WorkflowLine{
          const r=data[index];
          return {id:r.id,title:r.title||"未命名工作流",status:r.status,badge:runStatusView(r.status,r.closed_reason),
            done:r.progress?.done??0,total:r.progress?.total??0,flows:subflowCount(r),
            duration:durationText(r.started_at,r.finished_at,Date.now()),time:formatTime(r.updated_at??r.started_at),open:()=>choose(r.id)};
        }};
    });
    function startView(){
      templates.value=true;
      s.value.clearError();void s.value.loadTemplates(true);
    }
    function presets():DraftCatalog{
      const rows=(s.value.templates??[]).filter(t=>t&&t.source==="preset"&&t.key?.trim()&&t.name);
      return {
        items:rows.map(t=>({key:t.key,name:t.name,description:t.description||"",enabled:t.enabled!==false,
          label:(Array.isArray(t.plan?.flows)?t.plan.flows.length:0)+" 个子工作流"})),
        busyKey:starting.value,loading:!s.value.templates&&!s.value.templateError,error:s.value.templateError??"",
        retry:()=>void s.value.loadTemplates(true),
        choose:async key=>{
          const valid=()=>owns()&&templates.value&&!s.value.focusId;
          if(!valid()||blocked.value||!rows.some(t=>t.key===key&&t.enabled!==false))return;
          starting.value=key;s.value.clearError();
          try{
            const id=await s.value.startFromPreset(parent,key,valid);
            if(owns()&&id&&s.value.focusId===id)templates.value=false;
          }finally{starting.value=null;}
        },
      };
    }
    function valid(r:WorkflowRunOut){
      const header=list.value.find(l=>l.id===r.id);
      return owns(r.session_id)&&sameWorkflow(r,view.value?.run)&&(!header||!workflowOlder(r,header));
    }
    function show(d:Dialog){
      if(!valid(d.owner)||blocked.value)return;
      issue.value="";name.value=d.form==="save"?d.owner.title:"";note.value="";
      modal.value=d;
    }
    function templateScope(run:WorkflowRunOut):HistoryTemplateScope|null{
      const projectId=p.owner.projectId;
      if(p.scope.route!=="chat"||p.scope.panel!=="workflow"||projectId==null||projectId!==p.scope.projectId||
        run.session_id!==p.scope.sessionId||!p.scope.projects.some(row=>row.id===projectId&&!row.archived)||
        !p.scope.sessions.some(row=>row.id===run.session_id&&row.project_id===projectId&&row.status!=="archived"))return null;
      const scope={projectId,sessionId:run.session_id,runId:run.id};
      return historyTemplateKey(scope)?scope:null;
    }
    const stopTemplateObserve=watch(()=>{
      const run=view.value?.run;
      return run&&owns()?templateScope(run):null;
    },(scope,_,clean)=>{
      if(scope)clean(s.value.onHistoryTemplateChange(scope,()=>{templateRevision.value++;}));
    },{immediate:true,flush:"sync"});
    const saveMode=()=>historyTemplateMode(p.scope.profile,getCapabilitiesPort().hasNativeCapabilities);
    function saveGuard(run:WorkflowRunOut,scope:HistoryTemplateScope,shownGraph?:string|null){
      const epoch=templateEpoch,key=historyTemplateKey(scope),profile=p.scope.profile,mode=saveMode();
      return ()=>{
        const active=templateScope(run);
        return epoch===templateEpoch&&p.scope.profile===profile&&saveMode()===mode&&
          !!active&&historyTemplateKey(active)===key&&valid(run)&&
          (shownGraph===undefined||(shownGraph!==null&&displayedWorkflowGraph(view.value?.run.graph)===shownGraph));
      };
    }
    function saveTemplate(owner:WorkflowRunOut){
      const scope=templateScope(owner);
      if(!scope||!owner.graph||s.value.historyTemplateStatus(scope)?.kind==="pending")return;
      const mode=saveMode(),epoch=templateEpoch;
      const shown=mode==="guarded"?displayedWorkflowGraph(owner.graph):undefined;
      show({owner,title:"存为模板",label:"保存",body:"",form:"save",job:async()=>{
        if(epoch!==templateEpoch||mode!==saveMode()){issue.value="原工作台或资料库已切换。未提交。";return;}
        const current=saveGuard(owner,scope,shown);
        if(!current()){issue.value="显示的源计划已变化或无法核对。未提交。";return;}
        const result=await s.value.saveHistoryTemplate(scope,name.value.trim(),note.value.trim(),mode,current,shown);
        if(!current())return;
        templateRevision.value++;
        if(!result||result.kind==="not-submitted")issue.value=result?.message??"未提交；无法确认源工作流。";
      }});
    }
    async function recheckTemplate(owner:WorkflowRunOut,scope:HistoryTemplateScope){
      const current=saveGuard(owner,scope);
      if(blocked.value||!current())return;
      saving.value=true;
      try{await s.value.recheckHistoryTemplate(scope,current);}
      finally{saving.value=false;if(current())templateRevision.value++;}
    }
    function adjust(owner:WorkflowRunOut){
      show({owner,title:"调整计划",label:"发送要求并取消旧计划",form:"adjust",danger:true,
        body:"发送下面的要求，收到确认后将取消旧计划。不会自动创建新计划。",
        job:async()=>{
          const ok=await s.value.adjustDraft(owner.id,note.value);
          if(!ok)issue.value=s.value.error||"未确认送达，旧计划已保留。";
        }});
    }
    function terminalOwner(sessionId=parent){
      const pid=p.scope.projectId;
      const windowOk=owns(sessionId)&&p.scope.route==="chat"&&p.scope.panel==="workflow"&&
        pid!=null&&p.scope.projects.some(row=>row.id===pid&&!row.archived)&&
        p.scope.sessions.some(row=>row.id===sessionId&&row.project_id===pid&&row.status!=="archived");
      return {windowOk,sessionId:windowOk?sessionId:null,projectId:windowOk?pid:null};
    }
    function gate(snap:WorkflowProgramOut){
      const initialTarget=workbenchGate(snap);
      const initialOffer=initialTarget&&snap.run.status==="failed"
        ?verifiedTerminalGateOffer(snap,initialTarget,terminalOwner(snap.run.session_id)):null;
      return decision(snap,blocked.value,(d,label)=>{
        const currentSnap=view.value,currentTarget=currentSnap?workbenchGate(currentSnap):null;
        if(!initialTarget||!currentSnap||!currentTarget)return;
        const expected={runId:snap.run.id,sessionId:snap.run.session_id,status:snap.run.status,
          lastSeq:snap.run.last_seq,planRev:snap.run.plan_rev,flowKey:initialTarget.flowKey,
          nodeId:initialTarget.node.id,nodeKey:initialTarget.node.key,
          attemptNo:initialTarget.node.attempt_no,reworkRound:initialTarget.node.rework_round,
          nodeKind:initialTarget.node.kind,nodeStatus:initialTarget.node.status,
          projectId:p.owner.projectId};
        const currentOwner=terminalOwner(snap.run.session_id);
        if(!currentOwner.windowOk||!sameTerminalGateTarget(currentSnap,expected,currentTarget)||
            (snap.run.status==="failed"&&(d!=="abort"||!verifiedTerminalGateOffer(currentSnap,currentTarget,currentOwner)))){
          nodeNotice.value=stale;
          void s.value.loadProgram(snap.run.id,true,parent);
          return;
        }
        const {node,flowKey}=currentTarget;
        const usesWorktree=snap.flows.some(f=>(f.run.package_key??"")===flowKey&&f.run.isolation==="worktree");
        let submitted=false;
        const abortBody=snap.run.status==="failed"
          ?"将向后端提交中止等待节点「"+node.title+"」（仅影响该节点"+(usesWorktree?"，不清理工作树":"")+"，不会中止或合并其他子工作流）。"
          :(usesWorktree?"子工作流将停止，工作树将被清理。":"该等待节点与所属子工作流将被中止，不会继续推进。");
        show({owner:snap.run,title:label,label,danger:d==="abort"||d==="include",
          body:node.title+" · "+(d==="abort"?abortBody:d==="include"?"确认扩展本步骤的写入范围？":"确认后将按此决定继续。"),
          job:async()=>{
            if(submitted)return;
            const confirmEpoch=gateEpoch;
            const sameContext=()=>!released&&gateEpoch===confirmEpoch&&
              terminalOwner(expected.sessionId).windowOk&&s.value.focusId===expected.runId;
            const latestSnap=view.value,latest=latestSnap?workbenchGate(latestSnap):null;
            if(!sameContext()||!latestSnap||!latest||!sameTerminalGateTarget(latestSnap,expected,latest)){
              issue.value=stale;
              void s.value.loadProgram(expected.runId,true,parent);
              return;
            }
            if(snap.run.status==="failed"){
              if(d!=="abort"||!initialOffer){issue.value=stale;return;}
              gateController?.abort();
              const ctl=new AbortController();
              gateController=ctl;
              let freshSnap:WorkflowProgramOut;
              try{
                freshSnap=await s.value.readTerminalGateProgram(expected.runId,ctl.signal,sameContext);
              }catch{
                if(!sameContext())return;
                issue.value="无法核对工作流最新状态，本次未提交中止，请刷新核对。";
                return;
              }finally{
                if(gateController===ctl)gateController=null;
              }
              if(!sameContext())return;
              const freshOwner=terminalOwner(expected.sessionId);
              const freshTarget=workbenchGate(freshSnap);
              const freshOffer=verifiedTerminalGateOffer(freshSnap,freshTarget,freshOwner);
              if(!freshTarget||!freshOffer||!sameTerminalGateTarget(freshSnap,expected,freshTarget)){
                s.value.acceptProgramSnapshot(freshSnap,expected.runId,expected.sessionId,true);
                issue.value=stale;
                return;
              }
              const reconcileReadOnly=async(prefix:string)=>{
                const reconCtl=new AbortController();
                gateController?.abort();
                gateController=reconCtl;
                try{
                  const reconSnap=await s.value.readTerminalGateProgram(expected.runId,reconCtl.signal,sameContext);
                  if(!sameContext())return;
                  s.value.acceptProgramSnapshot(reconSnap,expected.runId,expected.sessionId,true);
                  issue.value=reconcileTerminalGateText(reconSnap,{...expected,fallbackTitle:node.title},prefix);
                }catch{
                  if(!sameContext())return;
                  issue.value=`${prefix}重新只读核对也未成功，请手动刷新后再确认（不会自动重发）。`;
                }finally{
                  if(gateController===reconCtl)gateController=null;
                }
              };
              const beforePost=()=>{
              const cur=view.value;
              return sameContext()&&!!cur&&sameTerminalGateTarget(cur,expected,workbenchGate(cur));
            };
              submitted=true;
              s.value.clearError();nodeNotice.value="";
              const result=await s.value.decideGateManual(
                expected.runId,freshOffer.flow_key,freshOffer.node_key,terminalGateAbortBody(freshOffer),beforePost,
              );
              if(!sameContext())return;
              if(result.status==="busy"){issue.value="工作流正在执行其他操作，本次未提交。";return;}
              if(result.status==="not_sent"){issue.value=stale;void s.value.loadProgram(expected.runId,true,parent);return;}
              if(result.status==="rejected"){
                if(result.statusCode>=500){
                  await reconcileReadOnly("本次中止提交结果未确认（服务端返回异常），");
                  return;
                }
                issue.value=result.message||"工作流或闸门状态已变化，未执行中止，请刷新核对。";
                void s.value.loadProgram(expected.runId,true,parent);
                return;
              }
              if(result.status==="unknown"){
                await reconcileReadOnly("本次提交结果未确认，");
                return;
              }
              const verified=verifiedTerminalGateAbortReceipt(result.snapshot,expected);
              if(!verified){
                await reconcileReadOnly("本次回执未能确认节点已中止，");
                return;
              }
              s.value.acceptProgramSnapshot(verified.snapshot,expected.runId,expected.sessionId,false);
              nodeNotice.value=terminalGateAbortSuccessText(verified.nodeTitle||node.title,verified.reason);
              return;
            }
            const beforePost=()=>{
              const cur=view.value;
              return sameContext()&&!!cur&&sameTerminalGateTarget(cur,expected,workbenchGate(cur));
            };
            submitted=true;
            s.value.clearError();nodeNotice.value="";
            const result=await s.value.decideGateManual(expected.runId,flowKey,node.key,{decision:d},beforePost);
            if(!sameContext())return;
            if(result.status==="busy"){issue.value="工作流正在执行其他操作，本次未提交。";return;}
            if(result.status==="not_sent"){issue.value=stale;void s.value.loadProgram(expected.runId,true,parent);return;}
            if(result.status==="rejected"){issue.value=result.message;void s.value.loadProgram(expected.runId,true,parent);return;}
            if(result.status==="unknown"){
              issue.value=result.message||"提交结果未确认，请刷新核对（不会自动重试）。";
              void s.value.loadProgram(expected.runId,true,parent);
              return;
            }
            const verifiedSnap=verifiedNonTerminalGateReceipt(result.snapshot,expected);
            if(!verifiedSnap){
              issue.value="本次回执未能确认节点状态已更新，请刷新核对（不会自动重试）。";
              void s.value.loadProgram(expected.runId,true,parent);
              return;
            }
            s.value.acceptProgramSnapshot(verifiedSnap,expected.runId,expected.sessionId,false);
            const outcome=singleNodeGateOutcome(verifiedSnap,flowKey,node.id,node.key,node.title);
            if(outcome)nodeNotice.value=outcome;
          }});
      },text=>{if(valid(snap.run))p.scope.addQuote?.(text);},p.scope.profile?.isolated===true,!!initialOffer);
    }
    function actions(snap:WorkflowProgramOut):ActionMenu|null{
      const owner=snap.run,id=owner.id,status=owner.status;
      const items=[];
      if(status==="draft"){
        items.push(option("start","开始执行",()=>show({owner,title:"开始工作流？",body:owner.title+" · 按当前计划执行。",label:"开始执行",
          job:()=>s.value.startProgram(id)}),"primary"));
        items.push(option("adjust","调整",()=>adjust(owner)));
      }
      if(status==="running")items.push(option("pause","暂停",()=>{if(valid(owner))void s.value.act(id,"pause");}));
      if(status==="paused")items.push(option("resume","继续",()=>{if(valid(owner))void s.value.requestResume(id);},"primary"));
      if(status==="draft"||status==="paused"){
        items.push(option("drop","放弃",()=>show({owner,title:"放弃这个工作流？",body:owner.title+" · 不能继续此计划。",
          label:"放弃工作流",danger:true,job:()=>s.value.act(id,"cancel")}),"danger-ghost"));
      }
      const failed=status==="failed"?failedNodeOf(snap):null;
      if(failed)for(const mode of ["checkpoint","fresh"] as const){
        const label=mode==="fresh"?"从头重做这一步":"从断点继续";
        items.push(option("retry-"+mode,label,()=>show({owner,title:label,label,body:failed.node.title,
          job:()=>s.value.retryNode(id,failed.flowKey,failed.node.key,mode)})));
      }
      return items.length?{items,busy:blocked.value||!valid(owner),small:false}:null;
    }
    function dialog(){
      const op=modal.value,w=s.value,changes=w.localChanges??w.drift;
      if(!p.visible||!changes&&!op)return;
      const owner=changes?.owner??op!.owner;
      const local=!!w.localChanges;
      const invalid=!valid(owner);
      const busy=saving.value||w.busy[owner.id]===true;
      const validation=op?.form==="save"?draftIssue(name.value,note.value):
        op?.form==="adjust"&&!note.value.trim()?"请输入调整要求":"";
      function close(){
        if(busy)return;
        if(changes){w.cancelDrift();w.closeDriftDiff();w.cancelLocalChanges();}
        modal.value=undefined;issue.value="";
      }
      async function submit(shared=false){
        if(!valid(owner)||saving.value||validation||s.value.busy[owner.id])return;
        saving.value=true;issue.value="";
        try{
          if(changes){
            if(local)await w.confirmLocalChanges(shared);else await w.confirmDrift();
          }else await op!.job();
          if(!issue.value&&modal.value===op&&(op?.form==="save"?valid(owner):owns(owner.session_id)))modal.value=undefined;
        }catch{issue.value="暂时无法确认结果，请先刷新核对。";}
        finally{saving.value=false;}
      }
      const files:WorkspaceCheck|null=changes?{local,files:changes.files,head:w.drift?.head,active:w.driftDiff,
        toggle:local?undefined:path=>void w.openDriftDiff(path),hide:w.closeDriftDiff}:null;
      const save:DraftFields|null=op?.form==="save"?{name:name.value,note:note.value,busy,error:"",rename:q=>name.value=q,describe:q=>note.value=q}:null;
      return {files,title:changes?"核对工作区":op?.title,body:op?.body,save,adjust:op?.form==="adjust"?{note:note.value,change:(q:string)=>note.value=q}:null,
        warning:issue.value||(invalid?stale:validation),danger:op?.danger===true,label:changes?local?"独立执行":"接受变化并继续":op?.label,
        invalid,validation,busy,submit,close};
    }
    watch(()=>p.visible&&view.value?.run.status==="draft"?view.value.run.id:null,id=>{
      if(id&&!s.value.templates)void s.value.loadTemplates();
    });
    const options=computed(()=>{
      const out:{label:string;value:string;template:string;flow:string}[]=[];
      const seen=new Set<string>();
      for(const template of s.value.templates??[]){
        if(!template.enabled||!template.key?.trim()||!Array.isArray(template.plan?.flows))continue;
        for(const entry of template.plan.flows){
          if(typeof entry?.key!=="string"||!entry.key.trim())continue;
          const value=JSON.stringify([template.key,entry.key]);
          if(seen.has(value))continue;
          seen.add(value);
          const title=typeof entry.title==="string"&&entry.title.trim()?entry.title:entry.key;
          out.push({value,label:template.name+" · "+title,template:template.key,flow:entry.key});
        }
      }
      return out;
    });
    function draftFlow(snap:WorkflowProgramOut,flow:WorkflowProgramOut["flows"][number]){
      const owner=snap.run,key=flow.run.package_key,title=flow.run.title||key;
      // 单步评估的角色已由下方轨道呈现；仅在没有其它范围或操作时把只读说明并入标题。
      const [node]=flow.nodes;
      const inlineReadonlyReview=flow.nodes.length===1&&node?.kind==="review"&&
        !(node.commands?.length||node.write_scope?.length)&&flow.run.isolation!=="worktree"&&
        key!=="integration"&&!(key&&options.value.length);
      return {key,title,inlineReadonlyReview,roles:roleChain(flow.nodes),scopeSummary:scopeSummary(flow.nodes),isolation:flow.run.isolation,options:options.value,
        select:(value:string)=>{
              const choice=options.value.find(row=>row.value===value);
              if(!key||!choice||!valid(owner))return;
              show({owner,title:"替换模板？",label:"替换模板",
                body:"「"+title+"」改用「"+choice.label+"」。仅更新草稿，不会立即执行。",
                job:async()=>{
                  if(!options.value.includes(choice)){issue.value=stale;return;}
                  await s.value.swapTemplate(owner.id,key,choice.template,choice.flow);
                }});
        }};
    }
    function draftStatus(snap:WorkflowProgramOut){
      const issues=s.value.planErrors[snap.run.id]??[];
      const unsupportedIsolated=p.scope.profile?.isolated&&snap.flows.some(f=>
        f.run.isolation==="worktree"||f.nodes.some(n=>n.kind==="execute"||n.kind==="check"||
          (n.commands?.length??0)>0||(n.write_scope?.length??0)>0||!!n.rework_to));
      return {issues,unsupported:!!unsupportedIsolated,parallel:snap.flows.length>1&&Array.isArray(snap.run.graph?.flows)?estimatedConcurrency(snap):null,
        templateError:s.value.templateError,reload:()=>void s.value.loadTemplates(true)};
    }
    function program(snap:WorkflowProgramOut){
      const run=snap.run,progress=progressOf(snap);
      const scope=templateScope(run);
      void templateRevision.value;
      const proof=scope?s.value.historyTemplateStatus(scope):null;
      const header:Header={title:run.title,stats:[progress.done+"/"+progress.total+" 步",run.rework_total>0?"返工 "+run.rework_total+" 次":"",run.resume_count>0?"已续跑 "+run.resume_count+" 次":"",run.started_at?"开始于 "+formatTime(run.started_at):""].filter(Boolean).join(" · "),
          badge:runStatusView(run.status,run.closed_reason),goal:run.goal,note:currentNote(snap),
          rationale:run.rationale,used:run.token_used,budget:run.token_budget,
          saved:proof?.kind==="verified"?proof.name:null,
          enabled:!!scope&&!!run.graph&&proof?.kind!=="pending"&&!blocked.value&&valid(run),
          back,save:()=>saveTemplate(run)};
      const pending=proof?.kind==="pending"?proof:null;
      return {header,pending,recheck:pending?.canVerify&&scope?()=>void recheckTemplate(run,scope):null,disabled:blocked.value||!valid(run),
        actions:actions(snap),gate:gate(snap),draft:run.status==="draft"?draftStatus(snap):null,nodeNotice:nodeNotice.value,notice:s.value.notices[run.id],
        flows:snap.flows.map(f=>({id:f.run.id,title:f.run.title,dependency:dependencyLabel(snap,f.run.package_key),
          draft:run.status==="draft"?draftFlow(snap,f):null,rows:timeline(snap,f,(thread,threadName)=>{if(valid(run))p.launch("subagent",{thread,threadName});})}))};
    }
    return {parent,owns,s,view,templates,starting,container,blocked,lists,refresh,startView,back,presets,program,dialog};
}

export type WorkflowProgramView=ReturnType<ReturnType<typeof useWorkflowSession>["program"]>;
export type WorkflowDialogView=NonNullable<ReturnType<ReturnType<typeof useWorkflowSession>["dialog"]>>;
