<script setup lang="ts">
import {computed} from "vue";
import {NButton,NTooltip} from "naive-ui";
import type {SummaryData,SummaryActions,View} from "../../panels/TaskSummary";
import DadaEmpty from "../../design/DadaEmpty.vue";
import DadaMascot from "../../design/DadaMascot.vue";
import SummaryIcon from "./SummaryIcon.vue";
import SummaryStatus from "./SummaryStatus.vue";
import SummaryCard from "./SummaryCard.vue";
const p=defineProps<{d:SummaryData;act:SummaryActions}>();defineEmits<{go:[View]}>();
const guides=[["rules","进度","执行到哪一步，随时可查"],["archive","产物","本次生成的文件，集中查看"],["subagents","协作","子代理与拓展，按需出现"]];
const collaboration=computed(()=>{const d=p.d,refs=d.loadedReferences;return(d.agents.length?d.agents.length+" 位子代理":refs?"协作记录":"嗒嗒直接处理")+
  (refs?(refs.entries.length?" · "+refs.entries.length+" 项已加载引用":""):(d.extensions.length?" · "+d.extensions.length+" 项拓展":""))});
</script>
<template>
  <template v-if="d.pristine">
    <DadaEmpty heading="任务的脉络，会在这里展开" body="开始对话后，嗒嗒会把进度、产物与协作信息整理在这里。"/>
    <div class="ts-empty-guide"><div v-for="[icon,name,note] in guides" :key="icon"><SummaryIcon :name="icon"/><span><strong>{{name}}</strong><small>{{note}}</small></span></div></div>
    <p class="ts-welcome-foot">从主对话发起任务，让嗒嗒开始整理。</p>
  </template>
  <template v-else>
    <div class="ts-overview"><DadaMascot variant="sketch" :size="48" :mood="d.status.status==='done'?'happy':'calm'"/>
      <div class="ts-overview-text"><div class="ts-overview-status" role="status"><span class="ts-status-lead">
        <span v-if="d.status.status==='running'" class="ts-status-dot" aria-hidden="true"/><SummaryStatus v-else :tone="d.status.status"/>
      </span><strong>{{d.status.title}}</strong></div><p>{{d.title}}</p></div>
    </div>
    <p v-if="d.status.hint" class="ts-status-hint">{{d.status.hint}}</p>
    <div v-if="d.goal" class="ts-goal"><SummaryIcon name="scheduled"/><span>{{d.goal.text}}</span><small>第 {{d.goal.turns}} 轮</small></div>
    <div v-if="d.steps.length" class="ts-progress">
      <div class="ts-progress-caption"><span>任务进度</span><span>{{d.done}} / {{d.steps.length}}</span></div>
      <div class="ts-bar" :data-tone="d.status.status" role="progressbar" :aria-valuemin="0" :aria-valuemax="d.steps.length" :aria-valuenow="d.done" aria-label="任务进度">
        <span class="ts-bar-fill" :style="{transform:'scaleX('+d.done/d.steps.length+')'}"/></div>
    </div>
    <div v-if="d.pending" class="ts-plan-actions"><NButton size="small" type="primary" @click="act.confirm(true)">确认执行</NButton><NButton size="small" @click="act.confirm(false)">停止任务</NButton></div>
    <SummaryCard v-if="d.steps.length" title="执行步骤" icon="rules" :count="d.done+'/'+d.steps.length" :closed="d.folds.progress" @toggle="act.fold('progress')">
      <div class="ts-rows ts-steps">
        <NTooltip v-for="(s,i) in d.steps" :key="s.key+'-'+i" :delay="400" :style="{maxWidth:'min(360px,80vw)',overflowWrap:'anywhere'}">
          <template #trigger>
            <component :is="s.agentId==null?'div':NButton" class="ts-step" :class="['is-'+s.status,{'btn-summary-row':s.agentId!=null}]"
              v-bind="s.agentId==null?{}:{block:true,quaternary:true,onClick:()=>act.locate(s.agentId!)}">
              <SummaryStatus :tone="s.status"/>
              <span class="ts-row-text"><span class="ts-row-title">{{s.title}}</span><span v-if="s.note" class="ts-row-note">{{s.note}}</span></span>
            </component>
          </template>
          <span>{{s.title}}<template v-if="s.note"> · {{s.note}}</template></span>
        </NTooltip>
      </div>
    </SummaryCard>
    <div class="ts-shortcuts">
      <button type="button" class="btn btn-outline btn-sm btn-block btn-summary-shortcut" @click="$emit('go','products')"><SummaryIcon kit="folder"/><span>{{d.files.length}} 份产物</span><SummaryIcon kit="arrowRight" css-name="arrow-right" :size="15"/></button>
      <button type="button" class="btn btn-outline btn-sm btn-block btn-summary-shortcut" @click="$emit('go','collaboration')"><SummaryIcon kit="robot"/><span>{{collaboration}}</span><SummaryIcon kit="arrowRight" css-name="arrow-right" :size="15"/></button>
    </div>
  </template>
</template>
