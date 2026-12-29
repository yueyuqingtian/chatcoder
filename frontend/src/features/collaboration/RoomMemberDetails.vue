<script setup lang="ts">
import {computed} from "vue";
import {NModal,NButton} from "naive-ui";
import {names,statusLabel,type Member,type Room,type Round,type Agent} from "../../../../client/src/components/collaboration/model";
import type {RoomsVM} from "../../native-desk/rooms";
import MemberModel from "./MemberModel.vue";
import CollabMarkdown from "./CollabMarkdown.vue";
const p=defineProps<{room:Room;member:Member;rounds:Round[];vm:RoomsVM}>();
const emit=defineEmits<{close:[];assign:[agent:Agent]}>();
const history=computed(()=>p.rounds.slice().reverse().flatMap(r=>r.jobs.filter(j=>j.agent===p.member.agent).map(j=>({r,j}))));
async function solo(){if(await p.vm.createSolo(p.room,p.member))emit("close");}
</script>
<template>
  <NModal :show="true" preset="card" role="dialog" aria-modal="true" :title="names[member.agent]" :closable="true"
    :style="{width:'min(560px,calc(100vw - 32px))'}" @update:show="v=>{if(!v)emit('close')}">
    <p class="co-inspect-subtitle">成员模型配置、实时上下文与历史回复</p>
    <div class="co-inspect">
      <div class="co-row co-between"><MemberModel :vm="vm" :room="room" :m="member"/><small v-if="room.contexts?.[member.agent]">上下文 #{{room.contexts[member.agent]?.slice(0,10)}}</small></div>
      <article v-for="({r,j},i) in history" :key="r.id+':'+i"><b>{{r.prompt}}</b><small> · {{statusLabel[j.state]}}</small>
        <CollabMarkdown v-if="j.text" :source="j.text" :en="vm.s.language==='en'"/><p v-if="j.error" role="alert">{{j.error}}</p></article>
    </div>
    <template #footer><div class="co-inspect-actions"><NButton :loading="vm.busy.value" :disabled="room.archived||!!vm.blocked([member],false)" @click="solo">新建独立单聊</NButton>
      <NButton type="primary" :disabled="room.archived" @click="emit('assign',member.agent)">指派任务</NButton></div></template>
  </NModal>
</template>
<style scoped>
.co-inspect-subtitle{margin:-4px 0 12px;color:var(--text-3)}
.co-inspect{display:grid;gap:12px;max-height:57dvh;overflow:auto}
.co-inspect article{min-width:0;border-block-start:1px solid var(--border);padding-block-start:8px}
.co-inspect-actions{display:flex;justify-content:flex-end;gap:8px}
</style>
