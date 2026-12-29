<script setup lang="ts">
import {computed,ref} from "vue";
import {NCollapseTransition,NDropdown,NTooltip} from "naive-ui";
import {names,statusLabel} from "../../../../client/src/components/collaboration/model";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import PromptBubble from "../../native-stream/PromptBubble.vue";
import RunStatusLine from "../../native-stream/RunStatusLine.vue";
import RoomSentResources from "./RoomSentResources.vue";
import TeamProcessView from "./TeamProcessView.vue";
import TeamExchange from "./TeamExchange.vue";
import {orderedTeam} from "./collabProcessAdapter";
import TeamAvatar from "./TeamAvatar.vue";
import CollabMarkdown from "./CollabMarkdown.vue";
import type {TeamSession} from "./teamSession";
import {modeName,type TeamJob,type TeamRound} from "./team";
const p=defineProps<{ctx:TeamSession;row:TeamRound}>();
const parallel=ref(false),showWork=ref<boolean>();
const workOpen=computed(()=>showWork.value??(p.row.plan?.state==="waiting_user"));
const events=computed(()=>p.ctx.byRound.get(p.row.id)??[]);
const replies=computed(()=>p.row.jobs.filter(j=>j.kind!=="exchange"));
const complete=computed(()=>replies.value.filter(j=>j.state==="done"&&j.text&&j.kind!=="planner"));
const entries=computed(()=>p.row.room_id!=null&&p.row.room_id!==p.ctx.room.id?[]:orderedTeam(p.row,events.value,p.ctx.view==="summary"));
function name(j:TeamJob){return j.display_name||names[j.agent];}
function use(j:TeamJob,execute=false){
  p.ctx.quote(name(j)+" 的方案\n"+j.text);
  if(execute){
    p.ctx.chosen=p.ctx.room.members.map(m=>m.member_id);
    p.ctx.strategy="orchestrated";
    p.ctx.vm.draft.value+="请按这份方案制定分工计划，待我确认后执行。";
  }
}
function summarize(){
  if(!p.ctx.select(p.ctx.room.lead_member_id))return;
  p.ctx.quote(complete.value.map(j=>name(j)+" 的回答\n"+j.text).join("\n\n"));
  p.ctx.vm.draft.value+="请综合以上观点，说明共识、分歧和建议。";
}
function more(key:string,j:TeamJob){
  if(key==="retry")void p.ctx.retry(p.row,j);
  if(key==="forward")p.ctx.quote(name(j)+" 的答复\n"+j.text);
  if(key==="member")p.ctx.go("team",j.member_id);
}
async function copy(text:string){
  try{await navigator.clipboard.writeText(text);p.ctx.vm.s.notify("已复制");}catch{p.ctx.vm.s.notify("复制失败，请手动选择正文。");}
}
const prefs=computed(()=>p.ctx.vm.directory.prefs.value);

</script>
<template>
  <section class="co-round co-shell-round co2-round" :data-round="row.id">
    <div class="co-mine">
      <div class="co-prompt-text"><PromptBubble :identity="ctx.room.generation+'-'+row.id" :text="row.prompt"/></div>
      <RoomSentResources :resources="row.resources"/>
    </div>
    <div class="co2-row co2-info">
      <button type="button" class="btn btn-ghost btn-sm" :aria-expanded="workOpen" @click="showWork=!workOpen">
        {{row.plan?.target_member_ids?.length===1?'定向回复':modeName(row.mode)}} · {{row.plan?.target_member_ids?.length??row.jobs.length}} 人
        <span v-if="row.plan?.calls">{{row.plan.calls}} 次调用</span>
        <span v-if="row.plan?.used||row.plan?.reserved">{{row.plan.used}} / {{row.plan.limit_total}} 轮{{row.plan.reserved?' · 进行中 '+row.plan.reserved:''}}</span>
        <Glyph class="co-caret" :class="{'is-open':showWork}" path="m9 6 6 6-6 6" :size="13"/>
      </button>
      <span class="co2-grow"/>
      <template v-if="row.mode==='parallel'&&complete.length>1&&!row.running">
        <button class="btn btn-outline btn-sm" :aria-pressed="parallel" @click="parallel=!parallel">{{parallel?'纵向阅读':'并排对比'}}</button>
        <button class="btn btn-ghost btn-sm" @click="summarize">综合观点</button>
      </template>
    </div>
    <NCollapseTransition :show="workOpen">
      <div class="co2-work">
        <small>{{row.plan?.reason}} {{row.plan?.summary}}</small>
        <button v-for="j in row.jobs" :key="j.job_id" type="button" class="btn btn-ghost btn-sm" @click="ctx.go('team',j.member_id)">
          <TeamAvatar :avatar="j.avatar" :size="19"/><b>{{name(j)}}</b><span class="co2-grow">{{j.step_title||j.role_name}}</span>
          <small>{{j.stage||statusLabel[j.state]||'已跳过'}}</small>
        </button>
      </div>
    </NCollapseTransition>
    <div class="co2-replies" :class="{'is-compare':parallel}">
      <template v-for="entry in entries" :key="entry.key">
      <TeamExchange v-if="entry.events.length||entry.live" :ctx="ctx" :row="row" :entry="entry"/>
      <article v-for="j in entry.jobs" :key="j.job_id" class="co2-answer co-article-body" :data-member="j.member_id" :data-kind="j.kind" :data-round-seq="entry.seq">
        <div class="co2-row">
          <button type="button" class="btn btn-ghost btn-sm" @click="ctx.go('team',j.member_id)"><TeamAvatar :avatar="j.avatar" :size="28"/><b>{{name(j)}}</b></button>
          <small class="co2-grow co-clip">{{[j.kind==='summary'?'最终汇总':j.step_title||j.role_name,j.model_name||j.model].filter(Boolean).join(" · ")}}</small>
          <NTooltip v-if="j.handoff?.window&&prefs.collab_show_context_bar"><template #trigger><button class="btn btn-ghost btn-xs" @click="ctx.go('activity',j.member_id)">约 {{Math.min(100,Math.round((j.handoff.fixed_tokens+j.handoff.history_tokens)*100/j.handoff.window))}}%</button></template>包含输出预留和估算的上下文开销，点击查看交接</NTooltip>
        </div>
        <RunStatusLine v-if="j.state==='running'" :label="j.stage||'处理中'" :start="j.started"/>
        <TeamProcessView v-if="j.tools?.length||j.thinking" :source="j" :room="ctx.room.id" :round="row.id"
          :active="j.state==='running'" :auto-think="prefs.collab_auto_expand_thinking" :auto-tools="prefs.collab_auto_expand_tools"/>
        <div v-if="j.text&&!(j.state==='running'&&j.text.trimStart().startsWith('{'))" class="co-shell-job-body desk-answer turn-agent-text">
          <CollabMarkdown :source="j.text" :streaming="j.state==='running'"/>
        </div>
        <p v-if="j.error" role="alert">{{j.error}}</p>
        <div v-if="j.state!=='running'" class="co2-row co2-reply-tools">
          <template v-if="j.state==='done'&&j.text">
            <button v-if="row.mode==='parallel'&&complete.length>1" class="btn btn-outline btn-sm" @click="use(j)">沿用此方案</button>
            <button v-if="j.kind==='summary'" class="btn btn-primary btn-sm" @click="use(j,true)">按方案执行</button>
            <button class="btn btn-ghost btn-sm" @click="ctx.quote(j.text,j.member_id)">追问</button>
            <NTooltip><template #trigger><button class="btn btn-ghost btn-sm btn-icon-only" aria-label="复制回答" @click="copy(j.text)"><Glyph :path="GLYPHS.copy" :size="14"/></button></template>复制回答</NTooltip>
          </template>
          <button v-if="j.state==='failed'&&!row.running" class="btn btn-outline btn-sm" :disabled="!!ctx.paused" @click="ctx.retry(row,j)">单独重试</button>
          <NDropdown trigger="click" :options="[{key:'member',label:'查看成员记录'},{key:'forward',label:'引用并转交',disabled:!j.text},{key:'retry',label:'仅重试此成员',disabled:!ctx.canEdit}]" @select="v=>more(v,j)">
            <button class="btn btn-ghost btn-sm btn-icon-only" :aria-label="name(j)+' 的更多操作'"><Glyph :path="GLYPHS.more" :size="15"/></button>
          </NDropdown>
        </div>
      </article>
      </template>
    </div>
    <div v-if="row.plan?.used&&!events.length&&ctx.view!=='summary'" class="co2-row">
      <button class="btn btn-ghost btn-sm" @click="ctx.go('activity')">查看 {{row.plan.used}} 轮交流记录</button>
    </div>
    <p v-if="row.plan?.error" role="alert">{{row.plan.error}}</p>
    <small v-else-if="row.plan?.state==='stopped'">已停止，已完成的答复仍可查看。</small>
  </section>
</template>
