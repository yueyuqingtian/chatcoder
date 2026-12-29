import {defineAsyncComponent,h,inject,provide,shallowRef,watch,type InjectionKey,type VNode} from "vue";
import type {NativeScope} from "../native/scope";
import type {NativeTranscriptModel} from "./types";
import {data} from "./tools";
const Inline=defineAsyncComponent(()=>import("./NativeInlineWorkflow.vue"));
type Target=Readonly<{session:number;turn:number;call:number;reply:number;key:string;run:number}>;
type Lease=Readonly<{current:()=>boolean;render:()=>VNode|null;release:()=>void}>;
const port:InjectionKey<(target:Target,event:MouseEvent)=>Lease|null>=Symbol("workflow.card");
export const useWorkflowCardPort=()=>inject(port,null);
const positive=(n:unknown):n is number=>typeof n==="number"&&Number.isSafeInteger(n)&&n>0;
export function provideWorkflowCardPort(scope:()=>NativeScope|undefined,model:()=>NativeTranscriptModel){
  const active=shallowRef<symbol>();
  watch([()=>scope()?.projectId,()=>scope()?.sessionId,()=>scope()?.route,()=>scope()?.full,
    ()=>scope()?.panel==="workflow",()=>model().loading,()=>model().syncPending,()=>model().syncError],
    ()=>{active.value=undefined;},{flush:"sync"});
  provide(port,(t,event)=>{
    const s=scope(),project=s?.projectId;
    if(!event.isTrusted||!s||!positive(project)||![t.session,t.turn,t.call,t.reply,t.run].every(positive)||!t.key)return null;
    function owned(){
      const m=model(),host=scope();
      if(!host||host!==s||host.route!=="chat"||host.full||host.panel==="workflow"||host.projectId!==project||
         host.sessionId!==t.session||m.sessionId!==t.session||m.embedded||m.loading||m.syncError||m.syncPending||
         !host.projects.some(p=>p.id===project&&p.archived===false)||
         !host.sessions.some(x=>x.id===t.session&&x.project_id===project&&x.status==="active"&&x.side_kind==null&&x.side_parent_id==null)||
         !m.turns.some(x=>x.id===t.turn&&x.session_id===t.session&&!x.inherited))return false;
      const rows=m.messages.filter(x=>x.session_id===t.session&&x.turn_id===t.turn&&x.thread_id==null&&
        x.sender_type==="agent"&&x.content?.call_key===t.key&&["plan_workflow","PlanWorkflow"].includes(String(x.content.tool)));
      const [c,r]=rows;
      return rows.length===2&&c.id===t.call&&c.msg_type==="tool_call"&&r.id===t.reply&&r.msg_type==="tool_result"&&
        r.content.tool===c.content.tool&&r.content.ok===true&&data(r.content.data).run_id===t.run;
    }
    if(!owned())return null;
    const owner=Symbol(),current=()=>active.value===owner&&owned(),release=()=>{if(active.value===owner)active.value=undefined;};
    active.value=owner;
    return Object.freeze({current,release,render:()=>current()?h(Inline,{key:t.run,scope:s,project,session:t.session,run:t.run,current,close:release}):null});
  });
}
