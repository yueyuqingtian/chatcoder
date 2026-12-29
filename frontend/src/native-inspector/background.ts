/** 会话项目只读快照 + 显式管理同一 Rust 宿主启动的索引作业。不是终端入口。 */
import {computed,defineComponent,h,nextTick,onBeforeUnmount,ref,shallowRef,watch} from "vue";
import {NButton} from "naive-ui";
import {ApiError,get,post,postCancel} from "../../../client/src/api/client.transport";
import {toolProps} from "./link";
import "./background.css";

type Phase="queued"|"process";
type Row={id:string;elapsed:number;received:number;phase:Phase};
type State="loading"|"unavailable"|"ready"|"failed";
const SHAPE=/^idx-[a-f0-9]{32}$/;
// Windows 受管 Job 的专用取消回执；自然退出或未知退出不能冒认为用户停掉的进程。
const PROCESS_CANCEL_EXIT=0x2a11;
function snapshot(data:unknown,session:number):Row[]{
  if(!data||typeof data!=="object"||!Array.isArray((data as {items?:unknown}).items))throw Error("invalid snapshot");
  const items=(data as {items:unknown[]}).items;
  if(items.length>100)throw Error("unbounded snapshot");
  const received=Date.now(),rows=new Map<string,Row>();
  for(const v of items){
    if(!v||typeof v!=="object")throw Error("invalid item");
    const row=v as Record<string,unknown>;
    if(row.kind!=="symbol-index")continue;
    if(typeof row.shell_id!=="string"||!SHAPE.test(row.shell_id)||rows.has(row.shell_id)||
       row.session_id!==session||(row.phase!=="queued"&&row.phase!=="process")||
       typeof row.elapsed!=="number"||!Number.isFinite(row.elapsed)||row.elapsed<0)
      throw Error("invalid job");
    rows.set(row.shell_id,{id:row.shell_id,elapsed:row.elapsed,received,phase:row.phase});
  }
  return [...rows.values()];
}

export const Background=defineComponent({
  name:"NativeBackground", props:toolProps,
  setup(p){
    const sid=p.owner.sessionId,projectId=p.owner.projectId;
    const rows=shallowRef<Row[]>([]),state=ref<State>("loading"),pending=ref(""),message=ref(""),fault=ref("");
    const now=ref(Date.now()),en=computed(()=>p.scope.language==="en"),stale=ref(false);
    const text=(zh:string,english:string)=>en.value?english:zh;
    const project=computed(()=>p.scope.projects.find(r=>r.id===projectId&&!r.archived&&!r.is_worktree));
    const heading=ref<HTMLElement>();
    const visible=()=>p.visible&&p.scope.route==="chat"&&sid!=null&&projectId!=null&&
      sid===p.scope.sessionId&&projectId===p.scope.projectId&&!!project.value&&
      p.scope.sessions.some(r=>r.id===sid&&r.project_id===projectId&&r.status==="active"&&
        r.side_parent_id==null&&r.side_kind==null&&!r.worktree_path);
    let epoch=0,timer=0,tick=0,read:AbortController|undefined,again=false,retired=false,lastAttempt=0;
    let lostControl:HTMLElement|undefined;
    const endpoint="/sessions/"+sid+"/bg-processes";
    function schedule(delay=100){
      if(!visible()||retired)return;
      if(read){again=true;return;}
      clearTimeout(timer);
      timer=window.setTimeout(()=>void refresh(),delay);
    }
    async function refresh(){
      if(!visible()||retired)return;
      if(read){again=true;return;}
      lastAttempt=Date.now();
      const stamp=epoch,signal=read=new AbortController();
      const still=()=>epoch===stamp&&visible()&&!signal.signal.aborted&&!retired;
      try{
        const data=await get<unknown>(endpoint,signal.signal);
        if(!still())return;
        const usable=snapshot(data,sid!);
        if(!again){
          rows.value=usable;state.value="ready";now.value=Date.now();stale.value=false;
          const source=lostControl;
          if(source)void nextTick(()=>{
            if(!still()||lostControl!==source)return;
            const target=document.activeElement;
            if(!source.isConnected){
              lostControl=undefined;
              if(target===document.body)heading.value?.focus({preventScroll:true});
            }else if(target!==source&&target!==document.body)lostControl=undefined;
          });
        }
      }catch(e){
        if(still()&&!again){
          rows.value=[];stale.value=false;
          state.value=e instanceof ApiError&&(e.status===403||e.status===404)?"unavailable":"failed";
        }
      }finally{
        if(read===signal){
          read=undefined;
          if(again){again=false;schedule(0);}
        }
      }
    }
    watch(()=>[visible(),p.scope.profile?.isolated===true] as const,([opened,isolated],_,cleanup)=>{
      epoch++;
      message.value=fault.value="";
      rows.value=[];stale.value=false;lostControl=undefined;
      state.value="loading";now.value=Date.now();
      if(!opened||!isolated)return;
      const event=(name:string,payload:Readonly<Record<string,unknown>>)=>{
        if(name==="sync.response"){schedule();return;}
        if((name==="bg.process.started"||name==="bg.process.exited"||name==="bg.process.cancelled"||
           name==="bg.process.failed"||name==="bg.process.unconfirmed")&&
           payload.session_id===sid&&payload.kind==="symbol-index"&&
           typeof payload.shell_id==="string"&&SHAPE.test(payload.shell_id)){
          if(name==="bg.process.unconfirmed")fault.value=text("未确认索引进程已退出。","Index process exit could not be confirmed.");
          if(name==="bg.process.failed")fault.value=text("索引未完成。可在诊断页查看状态。","Indexing failed. Check Diagnostics for status.");
          schedule();
        }
      };
      // 两种广播方式允许合并；仅以当前会话的真实快照为准，不用迟到事件恢复已退出的行。
      const session=p.scope.onSession?.(event),global=p.scope.onGlobal?.(event);
      function wake(){if(!document.hidden)schedule(0);}
      document.addEventListener("visibilitychange",wake);
      tick=window.setInterval(()=>{
        if(document.hidden)return;
        now.value=Date.now();
        // WS 断连/重连的最小补偿；只刷新当前打开的摘要。
        if(now.value-lastAttempt>=20000)schedule();
      },1000);
      schedule(0);
      cleanup(()=>{
        epoch++;
        clearTimeout(timer);clearInterval(tick);read?.abort();read=undefined;again=false;
        session?.();global?.();document.removeEventListener("visibilitychange",wake);
      });
    },{immediate:true});
    onBeforeUnmount(()=>{retired=true;epoch++;});
    async function mutate(row?:Row,e?:MouseEvent){
      const workspace=project.value?.path;
      if(retired||!visible()||!p.scope.profile?.isolated||!workspace||pending.value||stale.value||state.value!=="ready"||
         (row?!rows.value.some(r=>r.id===row.id):rows.value.length>0))return;
      const ticket=epoch;
      const work=row?.id??":start";
      pending.value=work;
      const control=e?.currentTarget;
      if(row&&control instanceof HTMLElement&&document.activeElement===control)lostControl=control;
      message.value=fault.value="";
      const same=()=>ticket===epoch&&visible()&&!retired;
      try{
        if(row){
          const result=await postCancel<{ok?:unknown;stopped?:unknown;returncode?:unknown;phase?:unknown}>(endpoint+"/"+encodeURIComponent(row.id)+"/stop");
          const cancelled=result?.phase==="queued"&&result.returncode===null;
          const terminated=result?.phase==="process"&&result.returncode===PROCESS_CANCEL_EXIT;
          if(result?.ok!==true||result.stopped!==true||!cancelled&&!terminated)throw Error("stop unconfirmed");
          if(same())message.value=cancelled?text("已取消排队，没有启动进程。","Queue entry cancelled; no process was started."):
            text("索引进程已停止。","Index process stopped.");
        }else{
          const result=await post<{shell_id?:unknown;error?:unknown}>("/symbol-index/rebuild",{workspace,session_id:sid});
          if(result?.error||typeof result?.shell_id!=="string"||!SHAPE.test(result.shell_id))throw Error("start unconfirmed");
          if(same())message.value=text("索引任务已提交。","Index task submitted.");
        }
      }catch{
        if(same())fault.value=row?text("未确认停止结果，请核对任务状态。","Stop not confirmed. Check the task status."):
          text("未确认索引任务已启动，请查看刷新后的列表。","Start not confirmed. Check the refreshed list.");
      }finally{
        if(same()){
          // POST 或读取结果未知时，直到下一份有效快照才允许再点，避免重复启动/停止。
          stale.value=true;
          if(read)again=true;
          else schedule(0);
        }
        pending.value="";
      }
    }
    const label=()=>text("项目符号索引","Project symbol index");
    return ()=>!visible()||!p.scope.profile?.isolated?null:h("section",{
      class:"ni-background","data-native-background":"","data-state":state.value,
      "aria-label":text("后台任务：本机项目索引","Background tasks: local project indexing"),
    },[
      h("header",{class:"ni-bg-head"},[
        h("strong",{ref:heading,tabindex:-1},text("本机项目索引","Local project indexing")),
        state.value==="ready"&&h(NButton,{size:"tiny",quaternary:true,type:"primary",
          "data-native-background-start":"","aria-disabled":!!pending.value||stale.value||rows.value.length>0,
          onClick:()=>void mutate()},{default:()=>text("重建本项目索引","Rebuild project index")}),
        state.value==="failed"&&h(NButton,{size:"tiny",quaternary:true,onClick:()=>schedule(0)},
          {default:()=>text("重新读取","Retry")}),
      ]),
      state.value==="ready"&&!fault.value&&!message.value&&
        h("p",text("只处理当前项目，不启动终端命令。","Only this project is indexed. No shell commands run.")),
      state.value==="loading"&&h("p",{role:"status"},text("正在读取…","Loading…")),
      state.value==="unavailable"&&h("p",{role:"status"},text("此会话的后台任务服务不可用。","Background tasks are unavailable for this session.")),
      state.value==="failed"&&h("p",{role:"alert"},text("未能读取后台任务。","Could not read background tasks.")),
      fault.value&&h("p",{role:"alert"},fault.value),
      message.value&&h("p",{role:"status"},message.value),
      state.value==="ready"&&(rows.value.length?h("ul",rows.value.map(row=>h("li",{key:row.id},[
        h("span",[label(),h("small",row.phase==="queued"?text("排队中","Queued"):
          text("运行中","Running")+" · "+Math.floor(row.elapsed+Math.max(0,now.value-row.received)/1000)+" s")]),
        h(NButton,{size:"tiny",quaternary:true,"data-native-background-stop":"","aria-disabled":!!pending.value||stale.value,
          "aria-label":(row.phase==="queued"?text("取消排队 · ","Cancel queued task · "):
            text("停止后台任务 · ","Stop background task · "))+label(),onClick:(event:MouseEvent)=>void mutate(row,event)},
          {default:()=>pending.value===row.id?text("正在处理…","Working…"):row.phase==="queued"?text("取消","Cancel"):text("停止","Stop")}),
      ]))):h("p",text("没有运行中的受管索引任务。","No managed index tasks running."))),
    ]);
  },
});