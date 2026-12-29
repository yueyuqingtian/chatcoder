import {computed,onBeforeUnmount,onMounted,ref,shallowRef,watch} from "vue";
import {api} from "../../../client/src/api/client";
import {deriveProgress,type ProgressSource} from "../../../client/src/components/chat/progressDerive";
import {subagentState} from "../../../client/src/components/chat/subagentStatus";
import type {NativeScope} from "../native/scope";
import {readBatch} from "../native/readBatch";

type Result<T extends (...args:never[])=>unknown>=Awaited<ReturnType<T>>;
export function useSessionData(s:NativeScope,sid:number){
  const project=s.projectId;
  const tasks=shallowRef<Result<typeof api.listSessionTasks>>([]);
  const agents=shallowRef<Result<typeof api.listSessionSubagents>>([]);
  const runs=shallowRef<Result<typeof api.listWorkflows>>([]);
  const turns=shallowRef<Result<typeof api.listTurns>>([]);
  const processes=shallowRef<Result<typeof api.listBgProcesses>["items"]>([]);
  const git=shallowRef<Result<typeof api.gitDiffStat>>();
  const todos=shallowRef<ProgressSource["todos"]>(null);
  const todoTurn=ref<number|null>(null),carried=ref(false);
  const stopping=ref(new Set<string>());
  const controller=new AbortController();
  const current=()=>!controller.signal.aborted&&sid===s.sessionId&&s.projectId===project&&s.route==="chat";
  let pending=false,dirty=false,timer=0,poll=0,readingGit=false;
  function schedule(){
    if(!current()||document.hidden)return;
    if(pending){dirty=true;return;}
    if(!timer)timer=window.setTimeout(()=>{timer=0;void load();},180);
  }
  async function load(){
    if(!current()||document.hidden)return;
    if(pending){dirty=true;return;}
    pending=true;
    const path="/turns/sessions/"+sid;
    try{
      const [steps,threads,flows,bg,history]=await readBatch([
        {path:path+"/tasks",single:()=>api.listSessionTasks(sid)},
        {path:path+"/subagents",single:()=>api.listSessionSubagents(sid)},
        {path:"/sessions/"+sid+"/workflows",single:()=>api.listWorkflows(sid)},
        {path:"/sessions/"+sid+"/bg-processes",single:()=>api.listBgProcesses(sid)},
        {path,single:()=>api.listTurns(sid)},
      ]);
      if(!current())return;
      if(steps.status==="fulfilled"&&Array.isArray(steps.value))tasks.value=steps.value.filter(t=>t.session_id===sid).sort((a,b)=>a.priority-b.priority||a.id-b.id);
      if(threads.status==="fulfilled"&&Array.isArray(threads.value))agents.value=threads.value;
      if(flows.status==="fulfilled"&&Array.isArray(flows.value))runs.value=flows.value;
      if(bg.status==="fulfilled"&&Array.isArray(bg.value?.items))processes.value=bg.value.items;
      if(history.status==="fulfilled"&&Array.isArray(history.value))turns.value=history.value.filter(t=>t.session_id===sid);
    }finally{
      pending=false;
      if(dirty){dirty=false;schedule();}
    }
  }
  let gitReadEpoch=0;
  async function readGit(fresh=false){
    if(!project||readingGit&&!fresh||!current()||document.hidden||s.profile?.git===false)return;
    const ticket=++gitReadEpoch;
    readingGit=true;
    const opts={sessionId:sid,signal:controller.signal,...(fresh?{freshness:"refresh" as const}:{})};
    try{
      const value=await api.gitDiffStat(project,opts);
      if(current()&&ticket===gitReadEpoch){
        if(value?.repos?.length){git.value=value;return;}
      }
    }catch{
      // plan-fix24-8：大仓或多子仓库 diff-stat 超时/异常时，降级查询轻量的 gitRepos，保证右上角工具卡仍展示 Git 栏与分支入口。
    }
    try{
      const repos=await api.gitRepos(project,opts);
      if(current()&&ticket===gitReadEpoch){
        if(Array.isArray(repos)&&repos.length){
          const totalFiles=repos.reduce((n,r)=>n+Math.max(0,Number(r.changes??0)),0);
          git.value={
            additions:-1,deletions:-1,files:totalFiles,
            repos:repos.map(r=>({
              rel:r.rel,name:r.name,branch:r.branch,detached:r.detached,oid:null,
              ahead:r.ahead,behind:r.behind,files:Math.max(0,Number(r.changes??0)),
              additions:-1,deletions:-1,
            })),
          };
        }else if(!fresh&&!git.value){
          git.value=undefined;
        }
      }
    }catch{if(current()&&ticket===gitReadEpoch&&!fresh&&!git.value)git.value=undefined;}
    finally{if(ticket===gitReadEpoch)readingGit=false;}
  }
  function wake(){schedule();void readGit();}
  const off=s.onSession?.((event,data)=>{
    if(!current()||data.session_id!=null&&data.session_id!==sid)return;
    if(event.startsWith("subagent.")){schedule();return;}
    if(data.thread_id!=null||data.is_subagent===true)return;
    if(event==="file.change")void readGit();
    // plan-mid1-1 按轮消费清单，回放的旧帧不能覆盖新一轮，正文增量不触发全量读取。
    if(event==="todo.updated"&&typeof data.turn_id==="number"&&Array.isArray(data.todos)){
      if(data.turn_id<(todoTurn.value??0)||data.turn_id<(turns.value.at(-1)?.id??0))return;
      todoTurn.value=data.turn_id;carried.value=!!data.carried;
      todos.value=data.todos.filter(t=>typeof t?.content==="string");
    }
    if(/^(turn|task|workflow|subagent|plan|bg|bg_process|todo|sync)\./.test(event))schedule();
    if(/^turn\.(completed|failed|cancelled|interrupted)$/.test(event))void readGit(true);
  });
  onMounted(()=>{
    void load();void readGit();
    poll=window.setInterval(()=>{void readGit();if(processes.value.length)schedule();},5000);
    document.addEventListener("visibilitychange",wake);window.addEventListener("focus",wake);
  });
  onBeforeUnmount(()=>{
    off?.();controller.abort();clearTimeout(timer);clearInterval(poll);
    document.removeEventListener("visibilitychange",wake);window.removeEventListener("focus",wake);
  });
  const members=computed(()=>agents.value.flatMap(a=>{
    let state=subagentState(a.status);
    if(state==="running"&&a.turn_status&&["failed","cancelled","interrupted","completed","done","rolled_back"].includes(a.turn_status))
      state=a.turn_status==="failed"?"failed":"stopped";
    if(state!=="running"&&a.turn_id==null&&a.task_id==null&&!a.message_count&&!a.spawn_message_id)return [];
    return [{id:a.agent_id,name:a.name||"子代理 #"+a.agent_id,state,turn:a.turn_id}];
  }));
  const latest=computed(()=>turns.value.reduce<number>((id,t)=>Math.max(id,t.id),0));
  watch(latest,id=>{if(todoTurn.value&&todoTurn.value<id)todos.value=null;});
  const plan=computed(()=>{
    const t=turns.value.filter(t=>t.plan_doc_path&&!t.inherited).sort((a,b)=>b.id-a.id)[0];
    if(!t||!(t.plan_status==="proposed"&&t.status==="awaiting_confirmation"||
      t.plan_status==="confirmed"&&["running","interrupted","awaiting_confirmation"].includes(t.status)))return;
    return {path:t.plan_doc_path!,awaiting:t.status==="awaiting_confirmation"};
  });
  const title=ref("任务执行计划");
  watch(()=>plan.value?.path,async(path,_,cleanup)=>{
    let stale=false;cleanup(()=>stale=true);title.value="任务执行计划";
    if(!path||!project)return;
    try{
      const file=await api.readProjectFile(project,path);
      const text=file.content.match(/^#{1,2}\s+(.+?)\s*#*$/m)?.[1];
      if(!stale&&current()&&text)title.value=text;
    }catch{ /* plan-mid1-1 文档尚未写完时保留计划入口。 */ }
  });
  const progress=(running:boolean,runId?:number|null)=>deriveProgress({
    tasks:tasks.value,turns:turns.value,todos:todos.value,todosTurnId:todoTurn.value,todosCarried:carried.value,
    runningTurnId:runId??null,isRunning:running,owners:members.value.map(a=>({id:a.id,running:a.state==="running",kind:"subagent"})),
  });
  async function stop(id:string){
    if(!current()||stopping.value.has(id))return;
    stopping.value.add(id);
    try{
      const receipt=await api.stopBgProcess(sid,id);
      if(current()&&!receipt.stopped)s.notify("后台任务已退出或未能停止，正在刷新");
    }catch{if(current())s.notify("停止后台任务失败");}
    finally{stopping.value.delete(id);schedule();}
  }
  return {progress,git,plan,title,members,agents,runs,processes,stop,stopping,current,readGit};
}
