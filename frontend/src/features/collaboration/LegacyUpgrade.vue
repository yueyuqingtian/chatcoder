<script setup lang="ts">
import {ref} from "vue";
import {NModal} from "naive-ui";
import {collaborationHttp as http} from "../../../../client/src/api/client";
import {names,type Room} from "../../../../client/src/components/collaboration/model";
import type {RoomsVM} from "../../native-desk/rooms";
import TeamRoster from "./TeamRoster.vue";
import {attachAccounts,roomPath,unique,errorMessage,rolePath,type Role,type Roster} from "./team";
const p=defineProps<{room:Room;vm:RoomsVM}>();
const visible=ref(false),saving=ref(false),issue=ref("");
const roster=ref<Roster>({members:[],lead_ref:""});
async function open(){
  const {vm,room}=p;
  if(room.running||room.queued)return;
  void vm.scan();
  const roles=await http.get<Role[]>(rolePath).catch(()=>[]);
  if(vm.active.value?.id!==room.id)return;
  const members=room.members.map((m,i)=>{
    const role=roles.find(r=>m.roles?.includes(r.key));
    return {ref:unique(),agent:m.agent,model:m.model,effort:m.effort,avatar:String(i),roles:m.roles??[],
      display_name:names[m.agent],role_name:role?.name??"",instructions:[role?.responsibilities,role?.system_prompt].filter(Boolean).join("\n"),
      access:"readonly" as const,name:m.name};
  });
  roster.value={members,lead_ref:members.find(m=>m.agent===room.roles_config?.planner_agent)?.ref??members[0]?.ref??""};
  visible.value=true;
}
async function upgrade(){
  if(saving.value)return;
  saving.value=true;issue.value="";
  try{
    const {room,vm}=p;
    const bound=attachAccounts(roster.value,vm.sources.value);
    const result=await http.patch<Room>(roomPath+"/"+room.id,{...bound,contract_version:2,roster_rev:0,default_strategy:room.default_mode??"parallel",upgrade:true,expected_updated:room.updated});
    if(vm.active.value?.id!==room.id||result.id!==room.id)return;
    visible.value=false;vm.select(room.id);
  }catch(e){issue.value=errorMessage(e);}finally{saving.value=false;}
}
</script>
<template>
  <button class="btn btn-outline btn-sm" :disabled="room.running||!!room.queued" @click="open">启用新版团队</button>
  <NModal v-model:show="visible" preset="card" class="co2-modal" title="为已有会话启用独立成员" :style="{width:'min(540px,94vw)'}">
    <p>将保留历史署名和原消息。为避免串用旧账号或未授权历史，每位成员从新上下文开始。确认后请使用新版工作台继续协作。</p>
    <TeamRoster v-model="roster" :sources="vm.sources.value" @scan="vm.scan(true)"/>
    <p v-if="issue" role="alert">{{issue}}</p>
    <div class="co2-actions"><button class="btn btn-ghost btn-md" @click="visible=false">取消</button><button class="btn btn-primary btn-md" :disabled="saving||vm.scanning.value" @click="upgrade">确认启用</button></div>
  </NModal>
</template>
