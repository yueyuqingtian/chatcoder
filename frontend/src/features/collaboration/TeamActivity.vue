<script setup lang="ts">
import {computed,ref,watch} from "vue";
import {NCollapseTransition} from "naive-ui";
import {statusLabel} from "../../../../client/src/components/collaboration/model";
import {SettingChoice as NamedSelect} from "../../design-support/namedSelect";
import NativeToolGroup from "../../native-stream/NativeToolGroup.vue";
import TeamAvatar from "./TeamAvatar.vue";
import {memberProcess} from "./collabProcessAdapter";
import type {Exchange,TeamJob,TeamTool} from "./team";
import type {TeamSession} from "./teamSession";
const p=defineProps<{ctx:TeamSession}>();
const filters=[["all","全部"],["tool","工具"],["exchange","交流"],["error","异常"]] as const;
const filter=ref<typeof filters[number][0]>("all"),details=ref(false),limit=ref(60),root=ref<HTMLElement>();
const options=computed(()=>{
  const people=new Map(p.ctx.room.members.map(m=>[m.member_id,m.display_name]));
  for(const e of p.ctx.eventRows){
    if(!people.has(e.from_member_id))people.set(e.from_member_id,e.sender_name);
    if(!people.has(e.to_member_id))people.set(e.to_member_id,e.recipient_name);
  }
  for(const row of p.ctx.rounds)for(const j of row.jobs)if(!people.has(j.member_id))people.set(j.member_id,j.display_name);
  return [{value:"",label:"全部成员"},...[...people].map(([value,label])=>({value,label}))];
});
type Item={key:string;round:number;seq:number;job?:TeamJob;event?:Exchange;tool?:TeamTool;failed:boolean;name:string};
const matches=computed(()=>{
  const rows:Item[]=[];
  const focus=p.ctx.eventFilter;
  function add(item:Item){
    const f=filter.value;
    if(f==="all"||f==="tool"&&item.tool||f==="exchange"&&item.event&&!item.tool||f==="error"&&item.failed)rows.push(item);
  }
  for(const row of p.ctx.rounds){
    for(const [i,j] of row.jobs.entries()){
      if(focus&&j.member_id!==focus)continue;
      const name=j.display_name,key=row.id+"-j-"+(j.job_id??i);
      const seq=j.started_seq??(j.kind==="summary"?Number.MAX_SAFE_INTEGER:i+1);
      const failed=!!j.error||j.state==="failed"||j.state==="stopped";
      add({key,name,seq,round:row.id,job:j,failed});
      for(const [n,t] of (j.tools??[]).entries()){
        add({key:key+"-t-"+n,seq:t.seq??seq,name,round:row.id,job:j,tool:t,failed:t.state==="failed"||t.ok===false});
      }
    }
  }
  for(const e of p.ctx.eventRows){
    if(focus&&e.from_member_id!==focus&&e.to_member_id!==focus)continue;
    const key="e-"+e.event_id;
    const seq=e.round_seq??10000+e.seq;
    add({key,name:e.sender_name,seq,round:e.round_id,event:e,failed:e.kind==="failed"});
    for(const [i,t] of (e.process?.tools??[]).entries())add({key:key+"-t-"+i,name:e.sender_name,
      seq:t.seq??seq,round:e.round_id,event:e,tool:t,failed:t.state==="failed"||t.ok===false});
  }
  return rows.sort((a,b)=>b.round-a.round||a.seq-b.seq);
});
const entries=computed(()=>matches.value.slice(0,limit.value).map(item=>({
  ...item,process:item.tool?memberProcess({tools:[item.tool]},p.ctx.room.id,item.round,item.tool.state==="running"):undefined,
})));
const handoff=computed(()=>p.ctx.handoff?.filter(m=>!p.ctx.eventFilter||p.ctx.eventFilter===m.member_id)??[]);
const overview=computed(()=>{
  if(!handoff.value.length)return p.ctx.handoffBusy?"正在核对交接范围…":"暂无可带入的历史";
  const values=handoff.value.map(m=>m.included_rounds);
  const scope=Math.min(...values)===Math.max(...values)?String(values[0]):Math.min(...values)+"–"+Math.max(...values);
  const total=handoff.value.reduce((sum,m)=>sum+(m.history_tokens||0),0);
  return "下轮每人带入 "+scope+" 轮历史 · 约 "+(total>9999?(total/1000).toFixed(1)+"k":total.toLocaleString())+" tokens"+(handoff.value.length>1?"（合计）":"");
});
watch([filter,()=>p.ctx.eventFilter],()=>{limit.value=60;if(root.value)root.value.scrollTop=0;});
watch(()=>[p.ctx.room.roster_rev,p.ctx.latest?.id,p.ctx.latest?.running],()=>{void p.ctx.preview();},{immediate:true});
</script>
<template>
  <div ref="root" class="co-wb-scroll co2-rail co2-progress">
    <div class="co2-rail-top">
      <div class="co2-segments" role="group" aria-label="进展筛选">
        <button v-for="[key,label] in filters" :key="key" class="btn btn-ghost btn-sm" :aria-pressed="filter===key" @click="filter=key">{{label}}</button>
      </div>
      <NamedSelect :config="{'aria-label':'按成员筛选进展',value:ctx.eventFilter,options,onUpdateValue:v=>ctx.eventFilter=String(v??'')}"/>
    </div>
    <button v-if="ctx.laterEvents" class="btn btn-outline btn-sm" :disabled="ctx.loadingEvents" @click="ctx.latestEvents">返回最新交流</button>
    <div v-if="ctx.eventFailure" role="alert">{{ctx.eventFailure}} <button class="btn btn-ghost btn-sm" @click="ctx.loadEvents()">重试</button></div>
    <p v-if="!entries.length" class="co2-hint">{{ctx.loadingEvents?'正在读取…':filter==='error'?'当前范围内未发现异常。':'当前范围还没有匹配的进展。'}}</p>
    <section v-for="(e,index) in entries" :key="e.key" class="co2-progress-entry">
      <button v-if="e.round!==entries[index-1]?.round" class="btn btn-ghost btn-sm" @click="ctx.jump(e.round)">定位第 {{e.round}} 轮</button>
      <div v-if="e.process" class="co2-process">
        <small>{{e.name}} · {{e.event?'交流工具':'工具操作'}}</small>
        <NativeToolGroup :items="e.process.model.messages" :model="e.process.model" :pending="e.process.pending" flat/>
      </div>
      <template v-else-if="e.event">
        <div class="co2-row"><b class="co2-grow">{{e.name}} → {{e.event.recipient_name}}</b>
          <small>{{e.event.kind==='requested'?'提问':e.failed?'失败':'答复'}}</small></div>
        <p class="co2-excerpt">{{e.event.text}}</p>
        <div class="co2-row">
          <button class="btn btn-ghost btn-sm" @click="ctx.jump(e.round)">定位</button>
          <button class="btn btn-ghost btn-sm" @click="ctx.quoteEvent(e.event)">引用</button>
          <button class="btn btn-ghost btn-sm" @click="ctx.quoteEvent(e.event,true)">追问</button>
        </div>
      </template>
      <template v-else-if="e.job">
        <div class="co2-row"><TeamAvatar :avatar="e.job.avatar" :size="22"/><b class="co2-grow">{{e.name}}</b>
          <small>{{e.job.stage||statusLabel[e.job.state]||'已跳过'}}</small></div>
        <p class="co2-excerpt" :role="e.failed?'alert':undefined">{{e.job.error||e.job.step_title||e.job.role_name||'参与讨论'}}</p>
      </template>
    </section>
    <button v-if="matches.length>limit" class="btn btn-outline btn-md" @click="limit+=60">显示更多进展</button>
    <button v-if="ctx.moreEvents" class="btn btn-ghost btn-sm" :disabled="ctx.loadingEvents" @click="ctx.loadEvents(true)">加载更早交流</button>
    <section class="co2-handoff">
      <div class="co2-row"><b class="co2-grow">交接上下文</b><button class="btn btn-ghost btn-sm" :disabled="ctx.handoffBusy" @click="ctx.preview">刷新</button></div>
      <p>{{overview}}</p>
      <button v-if="handoff.length" class="btn btn-ghost btn-sm" :aria-expanded="details" @click="details=!details">{{details?'收起技术详情':'查看技术详情'}}</button>
      <NCollapseTransition :show="details">
        <div>
          <div v-for="m in handoff" :key="m.member_id" class="co2-note">
            <b>{{ctx.room.members.find(v=>v.member_id===m.member_id)?.display_name}}</b>
            <p>固定提示 {{m.fixed_tokens.toLocaleString()}} · 历史 {{m.history_tokens.toLocaleString()}} · 窗口 {{m.window.toLocaleString()}}</p>
            <small>{{m.reason}}</small>
            <button v-for="e in m.entries.slice(0,5)" :key="e.round_id+e.author" class="btn btn-ghost btn-sm" @click="ctx.jump(e.round_id)">第 {{e.round_id}} 轮 {{e.author}} · {{e.sent_chars}} / {{e.original_chars}} 字</button>
          </div>
        </div>
      </NCollapseTransition>
    </section>
  </div>
</template>
