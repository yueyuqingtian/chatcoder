import {computed,nextTick,onBeforeUnmount,onMounted,proxyRefs,ref,shallowRef,watch} from "vue";
import {collaborationHttp as http} from "../../../../client/src/api/client";
import {orderedTeam} from "./collabProcessAdapter";
import type {RoomsVM} from "../../native-desk/rooms";
import {roomExportOwnerMatches,roomExportRoundKind,roomExportMaxBytes} from "./roomExport";
import {confirmDialog} from "../../design/confirmStore";
import type {MessageView,Strategy} from "../../core/collaboration";
import {errorMessage,memberTargets,roomPath,unique,modeName,type Exchange,type Handoff,type TeamRoom,type TeamJob,type TeamRound} from "./team";

export type TeamTab="team"|"activity"|"workspace"|"history";
type Page={items:Exchange[];next_cursor:number;more:boolean;room_id:number;project_id:number;generation:string};
const pausedStates=new Set(["paused_limit","waiting_user","paused_error"]);
const positions=new Map<string,{top:number;end:boolean;strategy:Strategy;recipients:string[];rev:number;view:MessageView;tab:TeamTab}>();
const literal=(text:string)=>text.split("\n").map(line=>"    "+line).join("\n");
export function useTeamSession(vm:RoomsVM,getRoom:()=>TeamRoom,show:()=>void,hide:()=>void){
  const room=computed(getRoom),owner=getRoom(),path=roomPath+"/"+owner.id,book=owner.project+":"+owner.id+":"+owner.generation;
  const {directory,draft}=vm;
  const pos=positions.get(book);
  const strategy=ref<Strategy>(pos?.strategy??owner.default_strategy);
  const view=ref<MessageView>(directory.prefs.value.collab_message_view);
  const defaults=()=>directory.prefs.value.collab_default_recipient==="lead"?[room.value.lead_member_id]:room.value.members.map(m=>m.member_id);
  const chosen=ref<string[]>(pos?.rev===owner.roster_rev?pos.recipients:defaults());
  const tab=ref<TeamTab>(pos?.tab??"team"),focusId=ref(""),eventFilter=ref(""),warning=ref(""),busy=ref(false);
  const eventRows=shallowRef<Exchange[]>([]),moreEvents=ref(false),loadingEvents=ref(false),eventFailure=ref("");
  const flow=ref<HTMLElement>(),container=ref<HTMLElement>(),atEnd=ref(pos?.end??true);
  const rounds=computed(()=>vm.page.value?.rounds as unknown as TeamRound[]??[]);
  const latest=computed(()=>rounds.value.at(-1));
  const current=computed(()=>rounds.value.find(r=>r.running));
  const paused=computed(()=>latest.value?.plan&&pausedStates.has(latest.value.plan.state)?latest.value:undefined);
  const canEdit=computed(()=>!!vm.page.value&&!room.value.archived&&!current.value&&!paused.value&&!room.value.running&&!vm.page.value?.queue?.length&&!busy.value);
  const pinned=new Map<string,string>();
  const parsed=computed(()=>memberTargets(draft.value,room.value.members,chosen.value,pinned));
  watch(draft,()=>{
    const next=memberTargets(draft.value,room.value.members,chosen.value,pinned);
    if(next.error)return;
    pinned.clear();
    next.mentions.forEach((id,name)=>pinned.set(name,id));
  },{immediate:true,flush:"sync"});
  const recipientText=computed(()=>parsed.value.ids.length===room.value.members.length?"全部成员":
    parsed.value.ids.map(id=>room.value.members.find(m=>m.member_id===id)?.display_name).filter(Boolean).join("、")||"选择成员");
  const byRound=computed(()=>{
    const result=new Map<number,Exchange[]>();
    for(const e of eventRows.value){const rows=result.get(e.round_id)??[];rows.push(e);result.set(e.round_id,rows);}
    return result;
  });
  const seenRev=ref(owner.roster_rev);
  watch(()=>room.value.roster_rev,rev=>{
    if(rev===seenRev.value)return;
    seenRev.value=rev;chosen.value=chosen.value.filter(id=>room.value.members.some(m=>m.member_id===id));
    if(!chosen.value.length)warning.value="原接收人已移除，请选择新的成员。";
    vm.clearStaged();
  });
  watch(()=>directory.prefs.value.collab_message_view,v=>view.value=v);
  const ctrl=new AbortController(),valid=()=>!ctrl.signal.aborted&&vm.active.value?.id===owner.id&&vm.active.value.project===owner.project&&vm.s.route==="collaboration"&&getRoom().generation===owner.generation;
  // plan-co2d-1 交流记录以三个可回溯的分页为窗口。用户查看早期记录时不因新消息强制跳回。
  const laterEvents=ref(false);
  const eventLimit=240;
  let seen=0,reload=false;
  async function loadEvents(earlier=false,latestPage=false){
    if(!earlier&&!latestPage&&laterEvents.value)return;
    if(loadingEvents.value){reload=true;return;}
    loadingEvents.value=true;eventFailure.value="";
    try{
      let more=false;
      if(latestPage)seen=0;
      do{
        const cursor=earlier?"before_seq="+(eventRows.value[0]?.seq??Number.MAX_SAFE_INTEGER):seen?"after_seq="+seen:"before_seq="+Number.MAX_SAFE_INTEGER;
        const data=await http.get<Page>(path+"/events?limit=80&generation="+owner.generation+"&"+cursor,ctrl.signal);
        if(!valid()||data.generation!==owner.generation||data.room_id!==owner.id||data.project_id!==owner.project)return;
        const previous=seen?eventRows.value:[];
        const map=new Map(previous.map(e=>[e.seq,e]));
        for(const event of data.items)map.set(event.seq,event);
        const next=[...map.values()].sort((a,b)=>a.seq-b.seq);
        if(earlier||!seen)moreEvents.value=data.more;
        more=!earlier&&!!seen&&data.more&&data.next_cursor>seen;
        if(!earlier){
          if(next.length>eventLimit)moreEvents.value=true;
          laterEvents.value=false;
          eventRows.value=next.slice(-eventLimit);
        }else{
          if(next.length>eventLimit)laterEvents.value=true;
          eventRows.value=next.slice(0,eventLimit);
        }
        seen=eventRows.value.at(-1)?.seq??0;
      }while(more&&valid());
    }catch(e){if(valid())eventFailure.value=errorMessage(e);}
    finally{loadingEvents.value=false;if(reload&&valid()){reload=false;void loadEvents();}}
  }
  async function latestEvents(){await loadEvents(false,true);}
  async function showFull(e:Exchange){
    try{await full(e);}catch(e){if(valid())eventFailure.value=errorMessage(e);}
  }
  async function full(e:Exchange){
    if(Array.from(e.text).length>=e.chars)return e.text;
    let value=e.text;
    while(Array.from(value).length<e.chars){
      const page=await http.get<Page>(path+"/events?event_id="+e.event_id+"&offset="+Array.from(value).length+"&generation="+owner.generation,ctrl.signal);
      const part=page.items[0];
      if(!valid()||!part?.text||part.event_id!==e.event_id||page.generation!==owner.generation||page.room_id!==owner.id||page.project_id!==owner.project||part.round_id!==e.round_id)throw Error("原文已失效，请刷新");
      value+=part.text;
    }
    eventRows.value=eventRows.value.map(v=>v.event_id===e.event_id?{...v,text:value}:v);
    return value;
  }
  watch(()=>latest.value?.plan?.last_seq,seq=>{if(seq&&seq>seen)void loadEvents();});
  let focus=()=>{};
  const workspaceTab=ref<"files"|"git">("files");
  function go(t:TeamTab,id=""){
    tab.value=t;focusId.value=id;
    if(t==="activity")eventFilter.value=id;
    show();
  }
  function select(id:string){
    if(!room.value.members.some(m=>m.member_id===id)){warning.value="这位成员已移出团队，请重新选择接收人。";return false;}
    chosen.value=[id];return true;
  }
  function quote(value:string,id?:string){
    if(id&&!select(id))return;
    const quoted=value.trim().split(/\r?\n/).map(line=>"> "+line).join("\n");
    draft.value=[draft.value.trimEnd(),quoted].filter(Boolean).join("\n\n")+"\n\n";
    hide();void nextTick(()=>focus());
  }
  async function quoteEvent(e:Exchange,ask=false){
    try{const value=await full(e);if(valid())quote(e.sender_name+" → "+e.recipient_name+"\n"+value,ask?e.from_member_id:undefined);}
    catch(err){warning.value=errorMessage(err);}
  }
  async function action(work:()=>Promise<void>){
    if(!valid()||busy.value||owner.archived)return;
    warning.value="";busy.value=true;
    try{await work();if(valid())await vm.read();}
    catch(e){if(valid())warning.value=errorMessage(e);}
    finally{busy.value=false;}
  }
  let uncertain:{body:string;id:string}|undefined;
  async function send(read:string[]=[],grants?:string[]){
    const sent=draft.value;
    const {ids,prompt,error}=parsed.value;
    if(error||!ids.length){warning.value=error||"请选择接收人";return;}
    if(!prompt&&!vm.hasStagedResources.value)return;
    if(!vm.page.value||paused.value||busy.value)return;
    const roomNow=room.value;
    const payload={
      contract_version:2,roster_rev:roomNow.roster_rev,generation:roomNow.generation,strategy:strategy.value,
      target_member_ids:ids,bindings:ids.map(id=>({member_id:id,binding_revision:roomNow.members.find(m=>m.member_id===id)?.binding_revision})),
      prompt:prompt||"请查阅所附资料并给出建议。",read_member_ids:read.filter(id=>ids.includes(id)),
      attachments:vm.stagedAttachments.value.map(({file_id,filename})=>({file_id,filename})),project_paths:[...vm.stagedPaths.value],
      session_refs:vm.stagedSessions.value.map(({kind,id})=>({kind,id})),extensions:vm.stagedExtensions.value.map(({kind,name,agents})=>({kind,name,agents})),
      resource_member_ids:vm.hasStagedResources.value?(grants??ids).filter(id=>ids.includes(id)):[],
    };
    if(vm.hasStagedResources.value&&!payload.resource_member_ids.length){warning.value="请指定资料接收成员。";return;}
    const audience=ids.map(id=>roomNow.members.find(m=>m.member_id===id)?.display_name).join("、");
    if((read.length||vm.hasStagedResources.value)&&!await confirmDialog({message:"本轮发给 "+audience+"。"+(read.length?"获准的内置成员可列目录、读取项目文件。":"")+(vm.hasStagedResources.value?"所选资料会发送给 "+roomNow.members.filter(m=>payload.resource_member_ids.includes(m.member_id)).map(m=>m.display_name).join("、")+"。":"")+"确认发送？"}))return;
    if(!valid()||roomNow.roster_rev!==room.value.roster_rev||draft.value!==sent)return;
    const body=JSON.stringify(payload);
    const id=uncertain?.body===body?uncertain.id:unique();
    await action(async()=>{
      uncertain={body,id};
      const result=await http.post<{id?:number;queued?:boolean;round?:TeamRound}>(path+(current.value?"/queue":"/send"),{...payload,request_id:id});
      if(!result.id&&!result.queued&&!result.round?.id)throw Error("未收到运行编号，请刷新核对");
      uncertain=undefined;
      vm.acknowledge(owner,sent);
      if(valid()){vm.clearStaged();atEnd.value=true;await nextTick();bottom();}
    });
  }
  async function stop(row:TeamRound){
    if(!valid())return;
    try{await http.post(path+"/stop?round_id="+row.id,{round_id:row.id,request_id:unique()});if(valid())await vm.read();}
    catch(e){warning.value=errorMessage(e);}
  }
  async function proceed(row:TeamRound,command:string,add?:number){
    if(!row.plan)return;
    if(command==="summarize"&&!await confirmDialog({message:"将本轮已有结果和交流交给参与本轮的汇总人整理，可能产生额外调用。继续吗？"}))return;
    await action(async()=>{await http.post(path+"/rounds/"+row.id+"/continue",{request_id:unique(),expected_rev:row.plan?.rev,action:command,add_rounds:add});});
  }
  function answer(row:TeamRound,approved:boolean,answers:Record<string,string|string[]>={}){
    const pending=row.pending;if(!pending)return;
    void action(async()=>{await http.post(path+"/answer",{approved,answers,id:pending.id,member_id:pending.member_id,job_id:pending.job_id,attempt:pending.attempt,round_id:row.id});});
  }
  async function retry(row:TeamRound,j:TeamJob){
    if(!select(j.member_id))return;
    if(room.value.members.find(m=>m.member_id===j.member_id)?.binding_revision!==j.binding_revision){warning.value="成员绑定已更改，请核对模型后重新发送。";return;}
    if(draft.value.trim()||vm.hasStagedResources.value){warning.value="请先处理当前草稿和引用。";return;}
    draft.value=row.prompt;
    if(row.resources||("read_authorized" in j&&j.read_authorized)){
      warning.value="已回填原问题，请重新选择资料与只读授权后发送。";focus();return;
    }
    await send();
  }
  async function queue(id:string,remove:boolean){
    await action(async()=>{if(remove)await http.del(path+"/queue/"+id);else await http.post(path+"/queue/"+id+"/flush",{});});
  }
  const handoff=shallowRef<Handoff[]>(),handoffBusy=ref(false);
  async function preview(){
    if(handoffBusy.value)return;
    handoffBusy.value=true;
    try{
      const value=await http.post<{members:Handoff[];roster_rev:number}>(path+"/handoff/preview",{prompt:parsed.value.prompt});
      if(valid()&&room.value.roster_rev===value.roster_rev)handoff.value=value.members;
    }catch(e){warning.value=errorMessage(e);}
    finally{handoffBusy.value=false;}
  }
  async function exportText(include:boolean){
    try{
      if(!valid())return;
      const lines=["# 协作记录",""];
      let size=32;
      function append(...parts:string[]){
        for(const part of parts){
          size+=new TextEncoder().encode(part).length+1;
          if(size>roomExportMaxBytes)throw Error("本次导出超过 2 MB，请减少加载的记录或只导出关键消息。");
          lines.push(part);
        }
      }
      for(const r of rounds.value){
        if(!roomExportOwnerMatches(r,{room:owner.id,project:owner.project})||("generation" in r&&r.generation!==owner.generation))throw Error("消息所属会话已变化，请刷新后导出。");
        if(roomExportRoundKind(r)!=="history"||pausedStates.has(r.plan?.state??""))continue;
        append("## 第 "+r.id+" 轮 · "+modeName(r.mode),"",literal(r.prompt),"");
        for(const item of orderedTeam(r,include?byRound.value.get(r.id)??[]:[])){
          for(const j of item.jobs.filter(j=>j.state==="done"))append(literal((j.display_name||j.agent)+" · "+(j.model_name||"")+"\n"+j.text),"");
          for(const e of item.events)append(literal(e.sender_name+" → "+e.recipient_name+"\n"+await full(e)),"");
        }
      }
      if(!valid())return;
      if(lines.length===2)throw Error("暂无已完成的记录可供导出。");
      const url=URL.createObjectURL(new Blob([lines.join("\n")],{type:"text/markdown;charset=utf-8"}));
      const link=document.createElement("a");link.href=url;link.download="协作记录-"+owner.id+".md";link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
    }catch(e){warning.value=errorMessage(e);}
  }
  function scroll(){const el=flow.value;if(el)atEnd.value=el.scrollHeight-el.scrollTop-el.clientHeight<52;}
  function bottom(){if(flow.value){flow.value.scrollTop=flow.value.scrollHeight;atEnd.value=true;}}
  function jump(id:number){
    const target=flow.value?.querySelector('[data-slot="'+id+'"]');
    if(!target){warning.value="该任务在更早的历史中，请加载早期记录后再定位。";return;}
    // plan-core4-1228：先定位虚拟占位，实体挂载后再用真实高度对齐轮次标题。
    const root=flow.value;
    hide();atEnd.value=false;target.scrollIntoView({block:"start"});
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      if(valid()&&root===flow.value&&target.isConnected)target.scrollIntoView({block:"start"});
    }));
  }
  async function earlier(){
    const el=flow.value,old=el?.querySelector("[data-round]");
    const top=old?.getBoundingClientRect().top;
    if(await vm.earlier(room.value)){await nextTick();if(el&&old&&top!=null)el.scrollTop+=old.getBoundingClientRect().top-top;}
  }
  let observer:ResizeObserver|undefined;
  let restored=false;
  function restore(){
    if(!flow.value||!vm.page.value||restored)return;
    restored=true;if(pos&&!pos.end)flow.value.scrollTop=pos.top;else bottom();
  }
  watch(rounds,()=>{void nextTick(restore);},{flush:"post"});
  onMounted(()=>{
    void loadEvents();restore();
    observer=new ResizeObserver(()=>{if(atEnd.value&&!vm.older.value)bottom();});
    if(container.value)observer.observe(container.value);
  });
  onBeforeUnmount(()=>{
    ctrl.abort();observer?.disconnect();
    if(positions.size>32)positions.delete(positions.keys().next().value!);
    positions.set(book,{top:flow.value?.scrollTop??0,end:atEnd.value,strategy:strategy.value,recipients:chosen.value,rev:room.value.roster_rev,tab:tab.value,view:view.value});
  });
  return proxyRefs({vm,room,rounds,current,latest,paused,path,canEdit,view,chosen,strategy,tab,workspaceTab,focusId,eventFilter,warning,busy,parsed,recipientText,byRound,
    eventRows,moreEvents,laterEvents,latestEvents,showFull,eventFailure,loadingEvents,handoff,handoffBusy,preview,go,select,loadEvents,full,quote,quoteEvent,action,send,stop,proceed,answer,retry,queue,exportText,scroll,bottom,jump,earlier,
    flow,container,atEnd,setFocus:(fn:()=>void)=>{focus=fn;},focus:()=>focus(),requestFocus:()=>{hide();void nextTick(()=>focus());},defaults});
}
export type TeamSession=ReturnType<typeof useTeamSession>;
