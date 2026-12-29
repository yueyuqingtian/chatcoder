<script setup lang="ts">
import {ref,computed} from "vue";
import {NInput} from "naive-ui";
import RoomChoice from "./RoomChoice.vue";
import {parseLimit} from "../../core/collaboration";
import type {TeamSession} from "./teamSession";
const p=defineProps<{ctx:TeamSession}>();
const row=computed(()=>p.ctx.paused??p.ctx.current);
const extra=ref("25"),value=computed(()=>parseLimit(extra.value,1,p.ctx.vm.directory.cap.value?.bounds.collab_exchange_limit?.[1]??10000));
</script>
<template>
  <div v-if="row&&(row.pending||ctx.paused)" class="co2-decision" role="region" aria-label="协作待办">
    <template v-if="row.pending">
      <b>{{row.pending.display_name||'成员确认'}}</b>
      <RoomChoice :key="row.pending.id" :pending="row.pending" :busy="ctx.busy" :respond="(id,approved,answers)=>{if(row?.pending?.id===id)ctx.answer(row,approved,answers);}"/>
    </template>
    <template v-else-if="row.plan">
      <strong>{{row.plan.pause_reason}}</strong>
      <p v-if="row.plan.next_question">{{row.plan.pending_count}} 个待处理问题 · {{row.plan.next_question}}</p>
      <div v-if="row.plan.state==='waiting_user'" class="co2-plan">
        <div v-for="step in row.plan.steps" :key="step.title">
          <b>{{ctx.room.members.find(m=>m.member_id===step.agent)?.display_name}} · {{step.title}}</b><div>{{step.instructions}}</div>
        </div>
        <small>内置成员仅使用已授权的只读能力。计划确认不会增加写入权限。</small>
      </div>
      <div class="co2-row">
        <template v-if="row.plan.state==='paused_limit'">
          <NInput v-model:value="extra" size="small" style="max-width:105px" :input-props="{'aria-label':'追加轮数',inputmode:'numeric'}" :status="value?undefined:'error'"><template #suffix>轮</template></NInput>
          <button class="btn btn-primary btn-sm" :disabled="ctx.busy||!value" @click="ctx.proceed(row!,'extend',value)">追加 {{value||''}} 轮</button>
        </template>
        <button v-else-if="row.plan.state==='waiting_user'" class="btn btn-primary btn-sm" :disabled="ctx.busy" @click="ctx.proceed(row!,'confirm')">确认分工</button>
        <template v-else-if="row.mode==='relay'&&row.jobs.some(j=>j.state==='failed')">
          <button class="btn btn-primary btn-sm" @click="ctx.proceed(row!,'retry')">重试</button><button class="btn btn-outline btn-sm" @click="ctx.proceed(row!,'skip')">跳过</button>
        </template>
        <button v-else class="btn btn-primary btn-sm" @click="ctx.proceed(row!,'resume')">继续交流</button>
        <button v-if="row.plan.state!=='waiting_user'" class="btn btn-outline btn-sm" @click="ctx.proceed(row!,'summarize')">汇总现有结果</button>
        <button class="btn btn-ghost btn-sm" @click="ctx.stop(row!)">停止</button>
      </div>
    </template>
  </div>
</template>
