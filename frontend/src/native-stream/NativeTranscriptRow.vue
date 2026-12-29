<script setup lang="ts">
import { parseServerTime } from "../../../client/src/utils/time";
import { TimeHandle } from "../plugins/messageActions";
import { GLYPHS } from "../../../client/src/components/iconkit/glyphs";
import { rememberProcess, workSections } from "./workSections";
import WorkSection from "./WorkSection.vue";
import { computed, ref, shallowRef, watch } from "vue";
import { NTooltip } from "naive-ui";
import type { MessageOut } from "@chatcoder/shared";
import { workDuration } from "../core/workDuration";
import { PlanDecision } from "./decisions";
import { CopyText } from "./markup";
import { rich } from "./markdownTree";
import {orderedHistoryView} from "./orderedHistoryView";
import ThinkingRow from "./ThinkingRow.vue";
import { original, publicMessage, textOf, type Row } from "./records";
import { split } from "./tools";
import { isProcessThought, processBlocks, uniquePendingKeys } from "./processBlocks";
import { messageTime, rowIcons } from "./rowModel";
import type { NativeTranscriptModel } from "./types";
import TurnChangesCard from "./TurnChangesCard.vue";
import TurnThreadCard from "./TurnThreadCard.vue";
import {useTurnRoster,type ThreadRow} from "./turnRoster";
import {threadPlacement} from "./turnThreadPlacement";
import NativeToolGroup from "./NativeToolGroup.vue";
import NativeMessageEntry from "./NativeMessageEntry.vue";
import NativeRegenerate from "./NativeRegenerate.vue";

defineOptions({ name: "NativeTranscriptRow" });
const props = defineProps<{ model: NativeTranscriptModel; row: Row; hit?: number }>();
const en = computed(() => !!props.model.en);
const candidate = computed(() => original(props.row, props.model));
const rowTurnId = computed(() => props.row.turn?.id ?? props.row.items[0]?.turn_id ?? null);
// plan-subagent-flow-1：子代理面板无主会话 TurnOut，运行中按当前线程活跃轮判定 active，避免流式输出时复制条跳动。
const active = computed(() => {
  if (!props.model.running) return false;
  if (props.model.childThreadReader) {
    return !props.model.runId || !rowTurnId.value || rowTurnId.value === props.model.runId;
  }
  return !!props.row.turn && !["completed","interrupted","failed","cancelled","rolled_back"].includes(props.row.turn.status) && (!props.model.runId || props.row.turn.id === props.model.runId);
});
const answer = computed(() => active.value ? "" : props.row.items.filter(item => item.sender_type === "agent" && publicMessage(item)).map(textOf).join("\n\n"));
const vote = ref(0);
const rating = computed(() => [{ mark: 1, label: en.value ? "Helpful" : "赞", icon: rowIcons.good },
  { mark: -1, label: en.value ? "Not helpful" : "踩", icon: rowIcons.bad }]);
const last = computed(() => props.row.items.at(-1));
const stamp = computed(() => last.value && messageTime(last.value, en.value));
const duration = computed(() => {
  const turn = props.row.turn;
  if (!turn?.started_at || !turn.completed_at || active.value) return "";
  const span = parseServerTime(turn.completed_at) - parseServerTime(turn.started_at);
  if (span > 0 && span < 1000) return en.value ? "<1s" : "不到 1 秒";
  return span > 0 ? workDuration(span, en.value, true) : "";
});
const owner = computed(() => {
  const turn=props.row.turn;
  return turn && turn.session_id===props.model.sessionId ? turn : undefined;
});
const savedReceipts=computed(()=>props.row.items.filter(x=>x.session_id===props.model.sessionId&&x.turn_id===owner.value?.id&&
  x.thread_id==null&&x.sender_type==="agent"&&x.msg_type==="tool_result"));
const recordGap=computed(()=>savedReceipts.value.some(x=>x.content.change_recorded===false||x.content.record_status==="unconfirmed"));
const savedWriteEvidence=computed(()=>recordGap.value||owner.value?.has_write_records===true||savedReceipts.value.some(x=>x.content?.ok===true&&!!x.content?.change_stat));
const processOwner=computed(()=>{
  if (props.model.embedded) return props.model.childTrace ?? owner.value;
  // plan-tr23-1 老轮次元数据可能晚于消息，已有同会话、同轮次的工具配对无需等待轮次详情。
  const id=rowTurnId.value,session_id=props.model.sessionId;
  return owner.value??(id&&session_id?{id,session_id}:undefined);
});
const ordered=computed(()=>{
  const m=props.model;
  if(active.value||m.embedded||m.loading||m.syncPending||m.syncError||m.bookmarkWindow||m.more||m.newer)return;
  return orderedHistoryView(props.row.items,owner.value,m.sessionId,value=>rich.test(value));
});
// plan-r0108-3：运行中轮次里由用户实时注入的补充消息交由 NativeLiveTail 按真实发生时序展示在 AI 最新步骤下方，避免倒挂在轮次顶部。
const visibleItems = computed(() => {
  if (!active.value || props.model.embedded || !rowTurnId.value || props.model.runId !== rowTurnId.value) {
    return props.row.items;
  }
  const initialId = owner.value?.user_message_id ?? props.row.items.find(
    m => m.sender_type === "user" && m.msg_type === "text" && m.thread_id == null,
  )?.id;
  if (initialId == null) return props.row.items;
  const filtered = props.row.items.filter(
    m => !(m.content?.compacted_in_turn===true && (props.model.live||props.model.thinking||Object.keys(props.model.toolEvents??{}).length)) &&
      !(m.sender_type === "user" && m.msg_type === "text" && m.thread_id == null && m.id !== initialId),
  );
  return filtered.length === props.row.items.length ? props.row.items : filtered;
});
const blocks = computed(() => processBlocks(visibleItems.value, processOwner.value, items=>split(items,props.model),
  !!props.model.embedded&&!!props.model.childThreadReader,ordered.value?.omitted));
// plan-errmsg23：进入会话首载或同步未完成时暂不挂载计划卡、子代理卡与变更卡，避免消息未齐前先闪现在底部再跳回原位。
const settling=computed(()=>!props.model.embedded&&(!!props.model.loading||(!!props.model.syncPending&&!props.model.running)));
const finished=computed(()=>owner.value?.status==="completed"||owner.value?.status==="done");
const keepPlanOpen=computed(()=>{
  const t=owner.value;
  if(!t)return true;
  return t.status==="awaiting_confirmation"||t.plan_status==="proposed";
});
const foldPlan=computed(()=>finished.value&&!keepPlanOpen.value);
const planAnchor=computed(()=>{
  const explicit=[...props.row.items].reverse().find(x=>x.msg_type==="plan"&&(x.content?.plan_status==="proposed"||x.content?.plan_doc_path))
    ??[...props.row.items].reverse().find(x=>x.msg_type==="plan");
  if(explicit)return explicit;
  if(foldPlan.value)return undefined;
  return [...props.row.items].reverse().find(x=>x.sender_type==="agent"&&x.msg_type==="text"&&!x.content?.thinking);
});
const hasPlan=computed(()=>!!props.row.turn&&(!!props.row.turn.plan_doc_path||!!props.row.turn.plan_status||props.row.turn.status==="awaiting_confirmation"||props.row.items.some(x=>x.msg_type==="plan")));
const roster=useTurnRoster();
const threadCards=computed(()=>threadPlacement(blocks.value,
  (!props.model.embedded&&roster?.rows(props.model.sessionId,owner.value?.id))||[],
  !props.model.loading&&!props.model.syncPending&&!props.model.syncError,active.value,!props.model.embedded&&!!owner.value&&!settling.value,!!owner.value?.inherited));
function openThread(thread:ThreadRow){roster?.open(props.model.sessionId,owner.value?.id,thread);}
const work=computed(()=>workSections(props.row,blocks.value,threadCards.value.dispatchCards,{
  foldPlan:foldPlan.value,
  foldTail:finished.value&&threadCards.value.tail.length>0,
}));
const tailHostKey=computed(()=>finished.value&&work.value.lastProcessKey?work.value.lastProcessKey:threadCards.value.tailAnchor);
const showFoldedPlanInProcess=computed(()=>!settling.value&&!planAnchor.value&&hasPlan.value&&foldPlan.value);
const choice=ref<boolean>();
watch(()=>props.row.key,()=>choice.value=undefined);
watch(active,v=>{if(v)choice.value=undefined;});
const timer=computed(()=>{
  const canCollapse=work.value.canCollapse&&!active.value;
  const collapsed=canCollapse&&!props.hit&&(choice.value??work.value.collapsed);
  return {duration:duration.value,canCollapse,enabled:canCollapse&&!props.hit,collapsed,
    change(){choice.value=!collapsed;rememberProcess(props.row,!collapsed);}};
});
const pending = computed(() => props.model.running && processOwner.value &&
  (props.model.childThreadReader ? active.value : props.model.runId === processOwner.value.id)
  ? uniquePendingKeys(props.row.items) : undefined);
const manualThoughts = shallowRef(new Set<number>());
function thoughtState(item:MessageOut){
  if(!isProcessThought(item,processOwner.value))return {};
  return {expanded:manualThoughts.value.has(item.id),onThoughtChange(open:boolean){
    const next=new Set(manualThoughts.value);
    if(open)next.add(item.id);else next.delete(item.id);
    manualThoughts.value=next;
  }};
}
</script>

<template>
  <article class="turn-group turn-flow ntr-turn" :data-turn-id="row.turn?.id">
    <template v-for="section in work.sections" :key="section.key">
      <TimeHandle v-if="section.key===work.firstKey&&!active&&(timer.canCollapse||duration)" :view="timer"
        :clock="{d:GLYPHS.clockCircle,size:14,stroke:1.8,name:'clock'}"/>
      <WorkSection :process="section.process" :open="!timer.collapsed">
      <template v-for="block in section.blocks" :key="block.key">
      <TurnThreadCard v-if="threadCards.dispatchCards.has(block.key)" v-bind="threadCards.dispatchCards.get(block.key)!" @open="openThread(threadCards.dispatchCards.get(block.key)!.row)"/>
      <NativeToolGroup v-else-if="block.kind !== 'item'" :model="model" :hit="hit"
        :groups="block.kind === 'tools' ? block.groups : undefined" :flat="block.kind === 'tools' && block.flat"
        :parts="block.kind === 'mixed' ? block.parts : undefined" :pending="pending"
        :resume-open="block.kind === 'mixed' && block.parts.some(p => p.kind === 'thought' && manualThoughts.has(p.item.id))">
        <template #reasoning="{ item }">
          <ThinkingRow v-if="ordered?.leading.has(item)" :text="ordered?.leading.get(item)?.value??''" :en="en"
            :data-message-id="item.id" :data-find-hit="hit===item.id||undefined" :tabindex="-1"
            :forced="hit===item.id" v-bind="thoughtState(item)"/>
          <NativeMessageEntry v-else :msg="item" :row="row" :model="model" :hit="hit"
            v-bind="thoughtState(item)" />
        </template>
      </NativeToolGroup>
      <template v-else-if="ordered?.texts.has(block.item)">
        <template v-for="piece in ordered?.texts.get(block.item)?.tail" :key="piece.key">
          <ThinkingRow v-if="piece.channel==='thinking'" :text="piece.value" :en="en"
            :data-message-id="piece.anchor" :data-find-hit="piece.anchor!==undefined&&hit===piece.anchor||undefined"
            :tabindex="piece.anchor!==undefined?-1:undefined"  :forced="hit!==undefined&&hit===ordered?.texts.get(block.item)?.thought.id"/>
          <NativeMessageEntry v-else-if="ordered?.texts.get(block.item)?.wholeText" :msg="block.item" :row="row" :model="model" :hit="hit"/>
          <section v-else class="turn-agent-text ntr-reply" :data-message-id="piece.anchor"
            :data-find-hit="piece.anchor!==undefined&&hit===piece.anchor||undefined" :tabindex="piece.anchor!==undefined?-1:undefined">
            <div class="md-body ntr-markup" :data-rendered-length="piece.value.length"><p class="ntr-plain">{{piece.value}}</p></div>
          </section>
        </template>
      </template>
      <ThinkingRow v-else-if="ordered?.leading.has(block.item)" :text="ordered?.leading.get(block.item)?.value??''" :en="en"
        :data-message-id="block.item.id" :data-find-hit="hit===block.item.id||undefined" :tabindex="-1"
        :forced="hit===block.item.id" v-bind="thoughtState(block.item)"/>
      <NativeMessageEntry v-else :msg="block.item" :row="row" :model="model" :hit="hit"
        v-bind="thoughtState(block.item)" />
      <PlanDecision v-if="!settling&&block.kind==='item'&&block.item===planAnchor&&hasPlan" :model="model" :row="row"/>
      <PlanDecision v-if="showFoldedPlanInProcess&&work.lastProcessKey===block.key" :model="model" :row="row"/>
      <TurnThreadCard v-for="thread in threadCards.after.get(block.key)" :key="thread.agent_id" :row="thread" @open="openThread(thread)"/>
      <div v-if="threadCards.tail.length&&tailHostKey===block.key" class="turn-subagents">
        <TurnThreadCard v-for="thread in threadCards.tail" :key="thread.agent_id" :row="thread" @open="openThread(thread)"/>
      </div>
      </template>
      </WorkSection>
    </template>
    <WorkSection v-if="showFoldedPlanInProcess&&!work.lastProcessKey" :process="true" :open="!timer.collapsed">
      <PlanDecision :model="model" :row="row"/>
    </WorkSection>
    <WorkSection v-if="finished&&threadCards.tail.length&&!tailHostKey" :process="true" :open="!timer.collapsed">
      <div class="turn-subagents">
        <TurnThreadCard v-for="thread in threadCards.tail" :key="thread.agent_id" :row="thread" @open="openThread(thread)"/>
      </div>
    </WorkSection>
    <div v-else-if="threadCards.tail.length&&!tailHostKey" class="turn-subagents">
      <TurnThreadCard v-for="thread in threadCards.tail" :key="thread.agent_id" :row="thread" @open="openThread(thread)"/>
    </div>
    <TurnChangesCard v-if="!settling&&owner&&!active&&!model.embedded&&!model.bookmarkWindow&&model.turnChanges" :model="model" :turn="owner" :evidence="savedWriteEvidence" :receipts="savedReceipts" :unrecorded="recordGap"/>
    <div v-if="answer && last" class="msg-actions scope-ai" data-actions="vue">
      <div class="msg-action-buttons" role="group" aria-label="回复操作">
      <CopyText :text="answer" :en="en" />
      <template v-if="!model.childThreadReader">
      <NTooltip v-for="item in rating" :key="item.mark"><template #trigger>
      <button type="button" class="btn btn-ghost btn-xs btn-icon-only msg-action" :class="{active:vote===item.mark}" :aria-pressed="vote === item.mark"
        :aria-label="item.label" :data-tip="item.label" @click="vote = vote === item.mark ? 0 : item.mark">
        <svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.96"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="item.icon" /></svg>
      </button></template>{{item.label}}</NTooltip>
      <NativeRegenerate :model="model" :source="candidate" />
      </template>
      </div>
      <time v-if="stamp" class="msg-timestamp" :datetime="stamp.datetime" :aria-label="stamp.label">{{ stamp.short }}</time>
    </div>

    <PlanDecision v-if="!settling&&!planAnchor&&!foldPlan&&hasPlan" :model="model" :row="row" />
  </article>
</template>

<style scoped>
.turn-subagents{display:flex;flex-direction:column;gap:var(--flow-gap)}
</style>
