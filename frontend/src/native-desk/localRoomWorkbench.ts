import {ref,shallowRef,watch,type ComputedRef} from "vue";
import {collaborationHttp as http} from "../../../client/src/api/client";
import {ApiError} from "../../../client/src/api/client.transport";
import type {Room} from "../../../client/src/components/collaboration/model";
import type {NativeScope} from "../native/scope";
import type {HistoryRound} from "../features/collaboration/roomHistory";
import {roomObservation,roomProject,restoreTranscript,type RoomObservation} from "./roomEntryRestore";

type Lane={room:number;project:number;path:string;generation:string};
const route="/collaboration/rooms/";
function receipt(value:unknown):Record<string,unknown>|undefined{
  if(!value||typeof value!=="object"||!("room_workbench" in value))return;
  const wire=value.room_workbench;
  if(wire&&typeof wire==="object"&&!Array.isArray(wire))return wire as Record<string,unknown>;
}

export function useLocalRoomWorkbench(s:NativeScope,active:ComputedRef<Room|undefined>,
  preview:()=>RoomObservation|undefined,stopObserving:()=>void,showHistory:(rows:HistoryRound[])=>void){
  const lane=shallowRef<Lane>(),entryBusy=ref(false),sending=ref(false),error=ref(""),notice=ref("");
  const picked=ref(false),text=ref(""),blockedDraft=ref("");
  let opening:AbortController|undefined,read:AbortController|undefined,epoch=0,timer=0;
  const valid=(owner:Lane)=>s.route==="collaboration"&&s.profileState==="ready"&&s.projectId===owner.project&&
      roomProject(s)?.path===owner.path&&active.value?.id===owner.room&&active.value.project===owner.project&&active.value.archived===false;
  function clear(){
    ++epoch;opening?.abort();opening=undefined;read?.abort();read=undefined;
    window.clearTimeout(timer);timer=0;
    lane.value=undefined;entryBusy.value=false;sending.value=false;
    error.value="";notice.value="";picked.value=false;text.value="";blockedDraft.value="";
  }
  function retireConfirmed(message:string){
    // 只在本次当前可写窗口降级时留后续未发的字；不写进任何房间的草稿账本。
    const unsent=text.value;
    clear();
    if(unsent.trim())blockedDraft.value=unsent;
    error.value=message;
  }
  watch([()=>s.route,()=>s.profileState,()=>s.projectId,()=>roomProject(s)?.path,()=>active.value?.id,
    ()=>active.value?.project,()=>active.value?.archived],clear,{flush:"sync"});
  async function enter(event:MouseEvent){
    if(!event.isTrusted||opening||lane.value)return;
    const old=preview(),project=roomProject(s),room=active.value;
    if(!old||!project||!room){
      error.value="无法核对上次房间的实体，请重新核对只读预览。";return;
    }
    const target:Lane={room:room.id,project:project.id,path:project.path,generation:old.generation};
    if(old.room!==target.room||old.project!==target.project||!valid(target)){
      error.value="当前房间或桌面能力未确认，仍为只读。";return;
    }
    clear();stopObserving();
    const token=epoch,ctl=opening=new AbortController();
    const current=()=>epoch===token&&opening===ctl&&!ctl.signal.aborted&&valid(target)&&preview()===old;
    entryBusy.value=true;
    try{
      // Only the new ordinary guarded read decides availability. The preview identity is a veto, never an access proof.
      const data=await http.get<unknown>(route+target.room+"?workbench_project_id="+target.project,ctl.signal,{verifyCurrent:current});
      if(!current())return;
      const proof=receipt(data);
      if(proof?.room_id!==target.room||proof.project_id!==target.project||proof.archived!==false||proof.lane!=="local_text"){
        error.value="普通工作台未能核对，仍为只读。";return;
      }
      if(proof.generation!==target.generation){
        error.value="此房间已换代。请先核对只读预览，再明确打开普通工作台。";return;
      }
      lane.value=target;
    }catch(reason){
      if(current()){
        const code=reason instanceof ApiError?reason.status:undefined;
        error.value=code===404?"当前项目的协作房间已不可用，已保持只读。":code===403?
          "当前桌面环境没有可核对的普通工作台权限，已保持只读。":
          "普通工作台暂不可用。此入口仅支持可核对的单一 ChatCoder 本机纯文本房间；已保持只读。";
      }
    }finally{
      if(opening===ctl){opening=undefined;entryBusy.value=false;}
    }
  }
  async function completed(owner:Lane,token:number,input:string,round:number,count:number){
    if(epoch!==token||lane.value!==owner||!valid(owner))return;
    const ctl=read=new AbortController();
    const current=()=>epoch===token&&lane.value===owner&&read===ctl&&valid(owner);
    try{
      const data=await http.get<unknown>(route+owner.room+"?restore_project_id="+owner.project+"&generation_receipt=1",
        ctl.signal,{verifyCurrent:current});
      if(!current())return;
      const proof=roomObservation(data,owner.room,owner.project),history=restoreTranscript(data,owner.room,owner.project);
      if(proof&&proof.generation!==owner.generation){
        retireConfirmed("房间已换代，普通工作台已关闭。上一条已确认发送，请在只读记录核对。");return;
      }
      if(!proof||!history){
        retireConfirmed("现在无法验证原房间，已返回只读。上一条已确认发送，不会重发。");return;
      }
      showHistory(history);
      if(history.some(h=>h.id===round&&h.prompt===input)){notice.value="本轮已结束。";return;}
      if(count<24)timer=window.setTimeout(()=>void completed(owner,token,input,round,count+1),650);
      else notice.value="已发送，当前仍没有完成记录。";
    }catch(reason){
      if(!current())return;
      const code=reason instanceof ApiError?reason.status:undefined;
      if(code===403||code===404||code===409){
        retireConfirmed("房间或权限已失效，已返回只读。上一条已确认发送，不会重发。");return;
      }
      notice.value="消息已确认发送，暂时无法读取完成记录。";
      if(count<24)timer=window.setTimeout(()=>void completed(owner,token,input,round,count+1),650);
    }finally{if(read===ctl)read=undefined;}
  }
  async function send(event:MouseEvent){
    const owner=lane.value,input=text.value.trim(),token=epoch;
    if(!event.isTrusted||!owner||!valid(owner)||!input||!picked.value||sending.value)return;
    sending.value=true;notice.value="";
    read?.abort();read=undefined;window.clearTimeout(timer);
    try{
      const data=await http.post<{id?:number;room_id?:number;project_id?:number}>(
        route+owner.room+"/send?workbench_project_id="+owner.project+"&workbench_generation="+owner.generation,
        {prompt:input,targets:["chatcoder"],mode:"parallel"},
        ()=>epoch===token&&lane.value===owner&&valid(owner)&&picked.value&&text.value.trim()===input,"error");
      if(epoch!==token||lane.value!==owner||!valid(owner))return;
      if(!Number.isSafeInteger(data?.id)||!data.id||data.id<1||
        data.room_id!=null&&data.room_id!==owner.room||data.project_id!=null&&data.project_id!==owner.project)throw Error();
      text.value="";picked.value=false;notice.value="已发送，等候本轮完成。";
      void completed(owner,token,input,data.id,0);
    }catch{
      if(epoch===token&&lane.value===owner){clear();error.value="普通发送未收到有效确认。已回到只读，请核对本轮记录；不会自动重试。";}
    }finally{if(epoch===token)sending.value=false;}
  }
  return {lane,entryBusy,sending,error,notice,picked,text,blockedDraft,enter,send,clear};
}
