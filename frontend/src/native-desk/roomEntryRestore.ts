import type {Room} from "../../../client/src/components/collaboration/model";
import {roomHistoryId,type HistoryRound} from "../features/collaboration/roomHistory";
import type {NativeScope} from "../native/scope";

const key="cc.collaboration.room";
export function previousRoom():number|undefined{
  try{
    const raw=localStorage.getItem(key);
    if(raw&&/^[1-9][0-9]{0,15}$/.test(raw)){
      const id=Number(raw);
      if(roomHistoryId(id))return id;
    }
  }catch{/* 私密模式无法访问偏好时，正常展示选择页 */ }
}
export function saveRoom(id:number){
  try{if(roomHistoryId(id))localStorage.setItem(key,String(id));}
  catch{/* 只保留当前窗口内的导航 */ }
}
export function roomProject(scope:NativeScope){
  const id=scope.projectId;
  if(!roomHistoryId(id))return;
  const rows=scope.projects.filter(p=>p.id===id);
  if(rows.length!==1||rows[0].archived!==false||!rows[0].path?.trim())return;
  return rows[0];
}
export function visibleRestoredRoom(list:Room[],room:number,project:number){
  const rows=list.filter(r=>r?.id===room);
  return rows.length===1&&rows[0].project===project&&rows[0].archived===false&&Array.isArray(rows[0].members)?rows[0]:undefined;
}
const object=(value:unknown)=>value&&typeof value==="object"&&!Array.isArray(value)?value as Record<string,unknown>:undefined;

// 只接收后端重新读取出的可见内容，不把名单、旧凭据或审批对象载入正在工作的会话。
export function restoreTranscript(value:unknown,room:number,project:number):HistoryRound[]|undefined{
  const receipt=object(value);
  if(!receipt||receipt.room_id!==room||receipt.project_id!==project||receipt.archived!==false||
    !Array.isArray(receipt.history)||receipt.history.length>20)return;
  const result:HistoryRound[]=[];
  let previous=0;
  for(const raw of receipt.history){
    const row=object(raw);
    if(!row||!roomHistoryId(row.id)||row.id<=previous||typeof row.prompt!=="string"||!Array.isArray(row.replies))return;
    const replies:HistoryRound["replies"][number][]=[];
    for(const rawReply of row.replies){
      const reply=object(rawReply);
      if(!reply||typeof reply.agent!=="string"||typeof reply.text!=="string")return;
      replies.push({agent:reply.agent,...(typeof reply.display_name==="string"?{display_name:reply.display_name}:{}),text:reply.text,error:""});
    }
    previous=row.id;
    result.push({id:row.id,prompt:row.prompt,replies});
  }
  return result;
}

export type RoomObservation={room:number;project:number;generation:string;epoch:string};
export function roomObservation(value:unknown,room:number,project:number):RoomObservation|undefined{
  const receipt=object(object(value)?.room_observation);
  if(receipt?.room_id!==room||receipt.project_id!==project||receipt.archived!==false||
    typeof receipt.generation!=="string"||!/^[0-9a-f]{32}$/.test(receipt.generation)||
    typeof receipt.epoch!=="string"||!/^(0|[1-9][0-9]{0,19})$/.test(receipt.epoch))return;
  return {room,project,generation:receipt.generation,epoch:receipt.epoch};
}

export function observationQuery(proof:RoomObservation,initial=false){
  return "open_project_id="+proof.project+"&open_generation="+proof.generation+
    (initial?"&open_epoch="+proof.epoch:"");
}

