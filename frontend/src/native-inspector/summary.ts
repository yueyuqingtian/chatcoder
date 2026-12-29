import {readBatch} from "../native/readBatch";
import {computed,type ExtractPropTypes,useId,ref,shallowRef,watch} from "vue";
export {default as Overview} from "../features/inspector/SummaryPanel.vue";
import {api} from "../../../client/src/api/client";
import type {SummaryActions,SummaryData} from "../panels/TaskSummary";
import {toolProps} from "./link";

import {noLoadedReferenceView,readLoadedReferenceView} from "../core/loadedExtensionReferences";
type Tone=SummaryData["status"]["status"];
const terms:Record<Tone,string>={
  pending:"等待中",running:"执行中",paused:"已暂停",interrupted:"已中断",cancelled:"已取消",
  done:"已完成",failed:"执行失败",queued:"排队中",
};
function tone(status?:string|null):Tone{
  if(!status)return "pending";
  if(Object.hasOwn(terms,status))return status as Tone;
  if(["success","completed","succeeded","finished"].includes(status))return "done";
  if(["in_progress","executing","active"].includes(status))return "running";
  if(["canceled","stopped"].includes(status))return "cancelled";
  if(["error","timed_out"].includes(status))return "failed";
  return "pending";
}
function blank():SummaryData{
  return {loading:false,failed:false,title:"",pristine:true,status:{status:"pending",title:"等待中"},pending:false,
    steps:[],done:0,agents:[],files:[],extensions:[],folds:{progress:false,subagents:false,extensions:false}};
}
function time(start:string|null|undefined,end:string|null|undefined){
  if(!start)return "";
  const ms=(end?Date.parse(end):Date.now())-Date.parse(start);
  if(!Number.isFinite(ms)||ms<0)return "";
  const s=Math.round(ms/1000),m=Math.floor(s/60);
  return m>=60?Math.floor(m/60)+" 小时 "+m%60+" 分":m?m+" 分 "+s%60+" 秒":s+" 秒";
}
export function useSummaryPanel(p:Readonly<ExtractPropTypes<typeof toolProps>>){
    const prefix=useId();
    const viewId=computed(()=>prefix+"-"+p.owner.projectId+"-"+p.owner.sessionId);
    const state=shallowRef(blank()),refresh=ref(0),partial=ref(false);
    let proposal:number|undefined,busy=false;
    const request=()=>refresh.value++;
    const refs=computed(()=>p.visible&&p.scope.route==="chat"&&p.owner.projectId===p.scope.projectId&&
      p.owner.sessionId===p.scope.sessionId?readLoadedReferenceView(p.scope,p.owner):noLoadedReferenceView);
    // plan-core4-1228：隐藏期间也可能切换会话，读请求和确认动作必须与同一会话绑定。
    watch(()=>[viewId.value,p.scope.projectId,p.scope.sessionId],()=>{
      state.value=blank();proposal=undefined;partial.value=false;busy=false;
    },{flush:"sync"});
    watch(()=>[p.visible,p.scope.projectId,p.scope.sessionId,viewId.value,refresh.value],(_,__,close)=>{
      if(!p.visible)return;
      const sid=p.scope.sessionId,pid=p.scope.projectId;
      if(p.owner.sessionId!==sid||p.owner.projectId!==pid){state.value=blank();return;}
      let gone=false,timer=0,inFlight=false,invalid=false;
      const schedule=(delay:number)=>{
        if(gone)return;
        clearTimeout(timer);
        timer=window.setTimeout(()=>void read().catch(unavailable),delay);
      };
      function invalidate(){
        if(gone)return;
        if(inFlight)invalid=true;
        else schedule(180);
      }
      const off=p.scope.onSession?.((event,payload)=>{
        if(gone||sid!==p.scope.sessionId||pid!==p.scope.projectId||payload.session_id!=null&&payload.session_id!==sid)return;
        if(/^(?:turn|task|workflow|artifact|subagent|plan|approval|session|sync)[.]/.test(event))invalidate();
      });
      function wake(){if(!document.hidden)invalidate();}
      document.addEventListener("visibilitychange",wake);
      close(()=>{gone=true;clearTimeout(timer);off?.();document.removeEventListener("visibilitychange",wake);});
      function unavailable(){
        inFlight=false;
        if(!gone){proposal=undefined;state.value={...state.value,loading:false,failed:true};}
      }
      proposal=undefined;partial.value=false;
      if(sid==null){state.value=blank();return;}
      state.value={...state.value,loading:true};
      async function read(){
        if(gone||inFlight||!sid)return;
        if(document.hidden)return;
        inFlight=true;invalid=false;
        const path="/turns/sessions/"+sid;
        const [steps,files,agents,turns]=await readBatch([
          {path:path+"/tasks",single:()=>api.listSessionTasks(sid)},
          {path:path+"/products",single:()=>api.listSessionProducts(sid)},
          {path:path+"/subagents",single:()=>api.listSessionSubagents(sid)},
          {path,single:()=>api.listTurns(sid)},
        ]);
        inFlight=false;
        if(gone||sid!==p.scope.sessionId||pid!==p.scope.projectId)return;
        const session=p.scope.sessions.find(row=>row.id===sid);
        const data=blank();
        data.folds=state.value.folds;
        data.title=session?.title||"当前会话";
        data.pristine=false;
        if(session?.goal_status==="active"&&session.goal_text)data.goal={text:session.goal_text,turns:session.goal_turns_used??0};
        data.failed=[steps,files,agents,turns].every(x=>x.status==="rejected");
        partial.value=!data.failed&&[steps,files,agents,turns].some(x=>x.status==="rejected");
        if(files.status==="fulfilled")data.files=files.value.files??[];
        if(agents.status==="fulfilled")data.agents=agents.value.filter(a=>a.message_count!==0||a.task_id!=null||tone(a.status)==="running")
          .map(a=>{
            const ended=a.turn_status&&["done","cancelled","failed","interrupted"].includes(tone(a.turn_status));
            const status=ended&&tone(a.status)==="running"?tone(a.turn_status):tone(a.status);
            return {id:a.agent_id,name:a.name,label:a.workflow?"工作流 · "+a.workflow.node_title:a.name,
              elapsed:time(a.created_at,status==="running"?null:a.updated_at),tone:status};
          });
        if(steps.status==="fulfilled"){
          data.steps=steps.value.filter(t=>!t.is_hidden).map(t=>({
            key:String(t.id),title:t.title,note:t.description||"",status:tone(t.status),
            agentId:data.agents.find(a=>a.id===t.agent_id)?.id,
          }));
          data.done=data.steps.filter(t=>t.status==="done").length;
        }
        const last=turns.status==="fulfilled"?turns.value.reduce<typeof turns.value[number]|undefined>(
          (latest,row)=>!latest||latest.id<row.id?row:latest,undefined):undefined;
        const status=last?tone(last.status):data.steps.find(t=>t.status==="running")?"running":
          data.steps.length&&data.done===data.steps.length?"done":"pending";
        proposal=last?.session_id===sid&&!last.inherited&&last.status==="awaiting_confirmation"&&last.plan_status==="proposed"?last.id:undefined;
        data.pending=proposal!==undefined&&!!p.scope.planAction;
        const idle=!last&&!data.steps.length&&turns.status==="fulfilled"&&steps.status==="fulfilled";
        data.status={status,title:idle?"空闲":data.pending?"等待确认计划":terms[status],
          hint:idle?"布置任务后，这里会显示执行步骤。":last?.summary??undefined};
        state.value=data;
        const active=last&&["running","pending","queued"].includes(status);
        if(invalid)schedule(180);else if(active)schedule(8000);
      }
      void read().catch(unavailable);
    },{immediate:true});
    const act:SummaryActions={
      fold(id){const a=state.value;state.value={...a,folds:{...a.folds,[id]:!a.folds[id]}};},
      async confirm(accepted){
        const sid=p.scope.sessionId;
        if(proposal===undefined||busy||sid==null||!p.scope.planAction)return;
        busy=true;
        const id=proposal,owner=viewId.value;
        try{
          await p.scope.planAction(sid,id,accepted);
          if(owner===viewId.value&&id===proposal){proposal=undefined;request();}
        }catch{if(owner===viewId.value)p.scope.notify("计划状态未确认，请刷新后重试。");}
        finally{if(owner===viewId.value)busy=false;}
      },
      file:path=>p.launch("files",{path}),
      openAgent:thread=>p.launch("subagent",{thread,threadName:state.value.agents.find(a=>a.id===thread)?.name}),
      locate:thread=>p.launch("subagent",{thread,threadName:state.value.agents.find(a=>a.id===thread)?.name}),
      manage:()=>p.scope.openSettings("extensions"),
    };
    return {state,partial,request,viewId,refs,act};
}
