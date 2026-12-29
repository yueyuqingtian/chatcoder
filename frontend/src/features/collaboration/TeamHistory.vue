<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NInput,NTooltip} from "naive-ui";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import {workDuration} from "../../core/workDuration";
import Glyph from "../../design/atoms/Glyph.vue";
import TeamAvatar from "./TeamAvatar.vue";
import type {TeamSession} from "./teamSession";
import type {TeamRound} from "./team";
const p=defineProps<{ctx:TeamSession}>();
const term=ref(""),size=ref(40),root=ref<HTMLElement>();
const stamp=(time:number)=>time?new Date(time).toLocaleString("zh-CN",{month:"numeric",day:"numeric",hour:"2-digit",minute:"2-digit"}):"";
const list=computed(()=>{
  const query=term.value.trim().toLowerCase();
  const hit=(v?:string)=>!!v&&v.toLowerCase().includes(query);
  return p.ctx.rounds.filter(row=>!query||hit(row.prompt)||hit(String(row.id))||
    row.jobs.some(j=>hit(j.display_name)||hit(j.text)||hit(j.error)||hit(j.step_title))||
    p.ctx.byRound.get(row.id)?.some(e=>hit(e.text))).reverse();
});
const page=computed(()=>list.value.slice(0,size.value));
function members(row:TeamRound){return [...new Map(row.jobs.map(j=>[j.member_id,j])).values()];}
function elapsed(row:TeamRound){
  if(row.running)return "进行中";
  const end=Math.max(0,...row.jobs.map(j=>j.ended_at??j.ended??0));
  return end>row.started?(end-row.started<1000?"不到 1 秒":workDuration(end-row.started,false,true)):"";
}
watch(term,()=>{size.value=40;if(root.value)root.value.scrollTop=0;});
</script>
<template>
  <div ref="root" class="co-wb-scroll co2-rail co2-history">
    <div class="co2-rail-top">
      <div class="co2-row">
        <NInput v-model:value="term" size="small" :input-props="{'aria-label':'搜索协作记录'}" clearable placeholder="搜索任务、回答、交流或成员"/>
        <NTooltip placement="bottom-end" :keep-alive-on-hover="false" :delay="320" :style="{pointerEvents:'none'}"><template #trigger><button class="btn btn-ghost btn-sm btn-icon-only" aria-label="导出 Markdown" :disabled="!ctx.rounds.length" @click="ctx.exportText(true)"><Glyph :path="GLYPHS.download" :size="16"/></button></template>导出已加载的完整轮次与交流</NTooltip>
      </div>
      <small>{{term.trim()?'匹配 '+list.length+' 轮':'已加载 '+list.length+' 轮'}}</small>
    </div>
    <p v-if="!page.length" class="co2-hint">{{term.trim()?'已加载的记录中没有匹配结果。':'还没有协作记录。'}}</p>
    <button v-for="row in page" :key="row.id" class="btn btn-ghost btn-md" @click="ctx.jump(row.id)">
      <span class="co2-row"><small class="co2-grow">{{stamp(row.started)}}</small><small>{{elapsed(row)}}</small></span>
      <b>{{row.prompt.split(/\r?\n/)[0]||'附带资料的任务'}}</b>
      <span class="co2-row">
        <span class="co2-stack"><TeamAvatar v-for="j in members(row).slice(0,5)" :key="j.member_id" :avatar="j.avatar" :size="18"/></span>
        <small class="co-clip">{{members(row).map(j=>j.display_name).join("、")}}</small>
      </span>
    </button>
    <button v-if="page.length<list.length" class="btn btn-outline btn-md" @click="size+=40">显示更多</button>
    <button v-else-if="ctx.vm.canReadMore.value" class="btn btn-outline btn-md" :disabled="ctx.vm.older.value" @click="ctx.earlier">加载更早的记录</button>
  </div>
</template>
