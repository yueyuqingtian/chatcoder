<script setup lang="ts">
import {computed} from "vue";
import {NButton,NTooltip} from "naive-ui";
import {titles,statuses,type SummaryData,type SummaryActions,type Kind} from "../../panels/TaskSummary";
import DadaEmpty from "../../design/DadaEmpty.vue";
import SummaryIcon from "./SummaryIcon.vue";
import SummaryStatus from "./SummaryStatus.vue";
import SummaryCard from "./SummaryCard.vue";
const p=defineProps<{d:SummaryData;act:SummaryActions}>();
const refs=computed(()=>p.d.loadedReferences),running=computed(()=>p.d.agents.filter(a=>a.tone==="running").length);
const note=computed(()=>refs.value?.status==="unavailable"?"当前没有已核对的普通消息可用。":refs.value?.status==="partial"?"仅核对已加载窗口中的部分消息或引用，未覆盖其余记录。":"只统计当前加载窗口中的普通消息，同一条消息中的重复引用只计一次。");
const icon=(k:Kind)=>({skill:"skills",plugin:"extensions",connector:"connector"})[k];
</script>
<template>
  <div class="ts-page-heading"><span>协作记录</span><h3>{{refs?"子代理与历史引用":"一起完成的工作"}}</h3><p>{{refs?"引用不表示已经执行，也不表示当前仍安装。":"了解谁参与了任务，用到了哪些能力。"}}</p></div>
  <DadaEmpty v-if="!refs&&!d.agents.length&&!d.extensions.length" heading="本轮由嗒嗒直接处理" body="使用子代理、技能、插件或连接器后，协作记录会自动出现在这里。"/>
  <template v-else>
    <SummaryCard title="子代理" icon="subagents" :count="running?'运行 '+running+' / 共 '+d.agents.length:d.agents.length" :closed="d.folds.subagents" @toggle="act.fold('subagents')">
      <div v-if="d.agents.length" class="ts-rows"><NButton v-for="a in d.agents" :key="a.id" block quaternary class="btn-summary-row" @click="act.openAgent(a.id,a.name)">
        <span class="ts-row-lead"><SummaryStatus :tone="a.tone"/></span><span class="ts-row-text"><span class="ts-row-title">{{a.label}}</span><span class="ts-row-note">{{statuses[a.tone]}}{{a.elapsed?' · '+a.elapsed:''}}</span></span><SummaryIcon name="arrow" :size="14"/>
      </NButton></div><p v-else class="ts-empty">{{refs?'当前摘要未显示子代理记录。':'本轮由嗒嗒直接处理，未使用子代理。'}}</p>
    </SummaryCard>
    <SummaryCard :title="refs?'消息中的拓展引用':'拓展'" icon="extensions" :closed="d.folds.extensions" :count="!refs?d.extensions.length:refs.status==='unavailable'?'待核对':refs.status==='partial'&&!refs.entries.length?'部分':refs.entries.length" @toggle="act.fold('extensions')">
      <div v-if="refs" :data-summary-references="refs.status">
        <p class="ts-footnote" role="status">{{note}}</p>
        <div v-if="refs.entries.length" class="ts-rows" role="list" aria-label="消息中的拓展引用"><div v-for="e in refs.entries" :key="e.kind+':'+e.name" class="ts-step" role="listitem">
          <SummaryIcon :name="icon(e.kind)"/><span class="ts-row-text"><span class="ts-row-title">{{e.name}}</span><span class="ts-row-note">{{titles[e.kind]}} · {{e.count}} 条消息</span></span>
        </div></div><p v-else class="ts-empty">{{refs.status==="loaded"?"已核对的消息中没有可显示的拓展引用。":"未能确认可显示的拓展引用。"}}</p>
      </div>
      <div v-else-if="d.extensions.length" class="ts-rows"><NTooltip v-for="e in d.extensions" :key="e.kind+':'+e.name" :delay="400" :style="{maxWidth:'min(360px,80vw)',overflowWrap:'anywhere'}">
        <template #trigger><NButton block quaternary class="btn-summary-row" @click="act.manage(e.kind)">
          <span class="ts-row-lead"><SummaryIcon :name="icon(e.kind)"/></span><span class="ts-row-text"><span class="ts-row-title">{{e.name}}</span><span class="ts-row-note">{{titles[e.kind]}}</span></span>
          <small v-if="e.count>1">×{{e.count}}</small><SummaryIcon name="arrow" :size="14"/></NButton></template>在设置中管理{{titles[e.kind]}}
      </NTooltip></div><p v-else class="ts-empty">用到的技能、插件与连接器会自动记录。</p>
    </SummaryCard>
  </template>
</template>
