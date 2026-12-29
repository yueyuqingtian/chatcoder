import {onBeforeUnmount,watch} from "vue";
import {collaborationHttp as http} from "../../../../client/src/api/client";
import {matchesCreation,isAmbiguous,type CreationCheck} from "../../../../client/src/components/collaboration/creationCheck";
import {titleOf,type Room} from "../../../../client/src/components/collaboration/model";
import type {RoomsVM} from "../../native-desk/rooms";
import {attachAccounts,copyRoster,isV2,unique} from "./team";
import {confirmDialog} from "../../design/confirmStore";

export function useLeftRoomMenu(vm:RoomsVM){
 const {s}=vm;let epoch=0,retired=false;
 const sharedLocks=new Set<string>();
 const viewing=()=>[s.route,s.projectId,vm.entry.value,vm.creating.value,vm.archived.value] as const;
 watch(viewing,()=>{epoch++;},{flush:"sync"});onBeforeUnmount(()=>{retired=true;epoch++;});
 function owned(room:Room){return !retired&&s.route==="collaboration"&&vm.rooms.value.find(r=>r.id===room.id&&r.project===room.project)&&s.projects.some(p=>p.id===room.project&&!p.archived);}
 async function clone(room:Room,target=room.project){
  if(!owned(room)||room.archived||!s.projects.some(p=>p.id===target&&!p.archived))return;
  if(isV2(room)){
    const start=epoch;
    const k="team:"+room.id+":"+target;
    if(sharedLocks.has(k))return;
    sharedLocks.add(k);
    try{
      if(!vm.sources.value.length)await vm.scan();
      if(start!==epoch||!owned(room))return;
      const roster=attachAccounts(copyRoster(room.members,room.lead_member_id),vm.sources.value);
      const result=await http.post<Room>("/collaboration/rooms",{...roster,project:target,request_id:unique(),contract_version:2,default_strategy:room.default_strategy});
      if(!isV2(result)||result.project!==target||result.id===room.id)throw Error("创建回执未核对");
      await vm.read();
      if(start===epoch&&owned(room)&&vm.rooms.value.some(r=>isV2(r)&&r.id===result.id&&r.generation===result.generation))vm.select(result.id);
    }catch(e){if(!retired)s.notify(e instanceof Error?e.message:"未能确认新会话，请刷新核对");}
    finally{sharedLocks.delete(k);}
    return;
  }
  const members=room.members.map(({agent,model,effort})=>({agent,model,effort}));
  const denied=vm.blocked(members,false);
  if(denied){s.notify(denied);return;}
  const k="clone:"+target+":"+room.id;if(!members.length||sharedLocks.has(k)||vm.busy.value)return;
  // 复制组成，不复制草稿、历史、确认权限或外部账号绑定。真回执和回读缺一不导航。
  const req:CreationCheck={project:target,members,title:"",mode:room.default_mode??"relay",owners:{},seen:new Set(vm.rooms.value.map(r=>r.id))};
  const same=(r:Room|undefined)=>matchesCreation(req,r)&&r.members.every((m,i)=>(m.effort??"")===(members[i].effort??""));
  const start=epoch;sharedLocks.add(k);
  try {
   let result:Room;
   try {result=await http.post<Room>("/collaboration/rooms",{project:target,members,title:"",default_mode:req.mode});}
   catch(e){if(isAmbiguous(e)){if(!retired)await vm.read();throw Error("无法确认是否已创建，请核对协作列表。本次不会自动重发。");}throw e;}
   if(retired)return;
   await vm.read();
   if(!same(result)||vm.failure.value||!same(vm.rooms.value.find(r=>r.id===result.id)))throw Error("新会话与预期不符，请核对协作列表。");
   if(epoch===start&&owned(room))vm.select(result.id);
   else if(!retired)s.notify("协作已创建，已保留当前会话。");
  }catch(e){if(!retired)s.notify(e instanceof Error?e.message:"创建结果未确认");}finally{sharedLocks.delete(k);}
 }
 async function remove(room:Room){
  if(!owned(room)||room.running||vm.busy.value)return;
  const k="del:"+room.id;if(sharedLocks.has(k))return;
  const start=epoch;sharedLocks.add(k);
  try{
   if(!await confirmDialog({title:"删除协作会话",message:"将永久删除「"+titleOf(room)+"」及其全部协作记录，无法恢复。项目文件不受影响。",confirmText:"永久删除",danger:true}))return;
   const now=vm.rooms.value.find(r=>r.id===room.id&&r.project===room.project);
   if(start!==epoch||!owned(room)||!now||now.running||now.archived!==room.archived)return;
   if(await http.del<boolean>("/collaboration/rooms/"+room.id)!==true)throw Error("删除未确认，请核对协作列表。");
   if(!retired){await vm.read();if(vm.failure.value||vm.rooms.value.some(r=>r.id===room.id))throw Error("删除尚未同步，请核对协作列表。");s.notify("已删除协作");}
  }catch(e){if(!retired)s.notify(e instanceof Error?e.message:"删除未确认");}finally{sharedLocks.delete(k);}
 }
 return {clone,remove};
}
