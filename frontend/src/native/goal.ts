/** 会话目标是状态记录，不激发额外模型请求。真实改变仅沿用 sessions/{id}/goal。 */
import {nextTick,onBeforeUnmount,ref,shallowRef,watch,useTemplateRef} from "vue";
import type {InputInst} from "naive-ui";
import {api} from "../../../client/src/api/client";
import type {GoalOut} from "@chatcoder/shared";
import type {NativeScope} from "./scope";

type Kind="read"|"active"|"completed"|"cancelled";
const status:Record<GoalOut["status"],[string,string]>={
  active:["进行中","Active"],none:["未设置","Not set"],
  completed:["已完成","Completed"],cancelled:["已取消","Cancelled"],
};
function valid(v:GoalOut){
  return v&&Object.hasOwn(status,v.status)&&(v.status==="none"||typeof v.text==="string")&&
    Number.isSafeInteger(v.turns_used)&&v.turns_used>=0;
}
export function useGoal(s:NativeScope){
    const lang=(zh:string,en:string)=>s.language==="en"?en:zh;
    const owner=ref(0),goal=shallowRef<GoalOut>(),text=ref("");
    const working=ref<Kind>(),fault=ref(""),changed=ref(false);
    const field=useTemplateRef<InputInst>("field");
    let ticket=0,source:HTMLElement|null=null,remote=0;
    const current=(id:number)=>id===owner.value&&(id===-1?s.route==="home"&&s.sessionId===null:s.route==="chat"&&s.sessionId===id);
    function reset(){
      ticket++;owner.value=0;goal.value=undefined;working.value=undefined;source=null;
      text.value="";fault.value="";changed.value=false;
    }
    function close(){
      if(working.value&&working.value!=="read")return;
      const previous=source,id=owner.value,project=s.projectId;
      reset();
      const order=ticket;
      void nextTick(()=>{
        if(ticket===order&&s.route==="chat"&&s.projectId===project&&s.sessionId===id&&previous?.isConnected)previous.focus({preventScroll:true});
      });
    }
    function update(id:number,v:Pick<GoalOut,"text"|"status"|"turns_used">){
      const p=s.sessions.findIndex(x=>x.id===id);
      if(p<0)return;
      const prev=s.sessions[p];
      if(prev.goal_text===v.text&&prev.goal_status===v.status&&prev.goal_turns_used===v.turns_used)return;
      const rows=s.sessions.slice();
      rows[p]={...prev,goal_text:v.text,goal_status:v.status,goal_turns_used:v.turns_used};
      s.sessions=rows;
    }
    async function submit(kind:Kind){
      const id=owner.value,value=text.value.trim(),stamp=remote;
      if(!id||!current(id)||working.value)return;
      if(kind!=="read"&&(!goal.value||changed.value))return;
      if(kind==="active"&&(!value||Array.from(value).length>2000))return;
      if((kind==="completed"||kind==="cancelled")&&
        (goal.value?.status!=="active"||value!==goal.value.text))return;
      if(id===-1){
        if(kind==="read"){
          text.value=s.homeGoal?.project===s.projectId?s.homeGoal.text:"";
          goal.value={text:text.value||null,status:text.value?"active":"none",turns_used:0} as GoalOut;
          void nextTick(()=>field.value?.focus());
        }else{
          s.homeGoal=kind==="active"?{project:s.projectId,text:value}:undefined;
          close();
        }
        return;
      }
      const order=++ticket;
      working.value=kind;fault.value="";
      try{
        const v=await (kind==="read"?api.getSessionGoal(id):kind==="active"?api.setSessionGoal(id,value):
          kind==="completed"?api.completeSessionGoal(id):api.cancelSessionGoal(id));
        if(ticket!==order||!current(id))return;
        if(!valid(v)||kind!=="read"&&(v.status!==kind||v.text!==value))
          throw Error(lang("服务器未确认目标状态。","The server did not confirm this goal."));
        const row=s.sessions.find(q=>q.id===id);
        if(remote!==stamp&&(row?.goal_text!==v.text||row.goal_status!==v.status)){
          changed.value=true;return;
        }
        update(id,v);goal.value=v;text.value=v.text??"";changed.value=false;
        working.value=undefined;
        if(kind!=="read"){
          const name=status[v.status][s.language==="en"?1:0];
          close();s.notify(lang("任务目标：","Goal: ")+name);
        }else void nextTick(()=>{if(ticket===order&&current(id))field.value?.focus();});
      }catch(e){
        if(ticket===order&&current(id))fault.value=(e instanceof Error?e.message:String(e)).slice(0,200);
      }finally{if(ticket===order)working.value=undefined;}
    }
    s.openGoal=(id,el)=>{
      if(owner.value||!id)return;
      if(id===-1 ? s.sessionId!==null||s.route!=="home" : s.sessionId!==id||s.route!=="chat")return;
      source=el;owner.value=id;
      void submit("read");
    };
    const off=s.onSession?.((event,payload)=>{
      const id=s.sessionId;
      if(!id||event!=="goal.updated"||(payload.session_id!=null&&payload.session_id!==id))return;
      const v=payload as unknown as GoalOut;
      if(!valid(v))return;
      remote++;update(id,v);
      if(current(id)&&!working.value&&(goal.value?.text!==v.text||goal.value.status!==v.status))
        changed.value=true;
    });
    // Same numeric session or same route is not evidence of the same project.
    watch([()=>s.projectId,()=>s.sessionId,()=>s.route],reset,{flush:"sync"});
    onBeforeUnmount(()=>{off?.();s.openGoal=undefined;reset();});

    return {owner,goal,text,working,fault,changed,lang,submit,close,status};
}
