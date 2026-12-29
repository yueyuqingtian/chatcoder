<script setup lang="ts">
import {computed} from "vue";
import {parseServerTime} from "../../../client/src/utils/time";
import RunStatusLine from "./RunStatusLine.vue";
import {rewriteDsmlForStream} from "../../../client/src/components/chat/dsmlStream";
import {Markup} from "./markup";
import NativeToolGroup from "./NativeToolGroup.vue";
import NativeMessageEntry from "./NativeMessageEntry.vue";
import ThinkingRow from "./ThinkingRow.vue";
import type {Row} from "./records";
import {useActiveReadOwner,canAttachThought,exactPersistedRead} from "./liveReadOwner";
import TurnThreadCard from "./TurnThreadCard.vue";
import {useTurnRoster} from "./turnRoster";
import {threadPlacement} from "./turnThreadPlacement";
import {liveSteps,liveBlocks,type LiveStep} from "./liveSteps";
import type {NativeTranscriptModel} from "./types";

defineOptions({name:"NativeTranscriptLive"});
const p=defineProps<{model:NativeTranscriptModel}>();
const readOwner=useActiveReadOwner();
// 增量与落库读取交接后只由持久轮绘制一次；未落库事件、其余工具和消息正文仍保持原来顺序。
const steps=computed(()=>liveSteps(p.model));
const tail=computed(()=>steps.value[steps.value.length-1]);
// Growing the last paragraph must not rebuild/re-key every earlier tool or markdown block.
const liveRow=computed<Row>(()=>({
  key:"live:"+(p.model.runId??0),
  turn:p.model.turns.find(t=>t.id===p.model.runId),
  items:[],
}));
const prefix=computed<LiveStep[]>((previous)=>{
  const next=steps.value.slice(0,-1).map(s=>({...s,groups:s.groups.filter(g=>!exactPersistedRead(readOwner?.value,g))}));
  if(previous&&next.length===previous.length&&next.every((s,i)=>{
    const old=previous[i];
    return s.key===old.key&&s.user===old.user&&s.text===old.text&&s.thinking===old.thinking&&s.groups.length===old.groups.length&&
      s.groups.every((g,j)=>g.key===old.groups[j].key&&g.extra===old.groups[j].extra);
  }))return previous;
  return next;
});
const blocks=computed(()=>liveBlocks(prefix.value,p.model));
const lastToolBlockKey=computed(()=>{
  for(let i=blocks.value.length-1;i>=0;i--){
    const b=blocks.value[i];
    if(b.kind!=="item"&&!(b.kind==="tools"&&b.flat))return b.key;
  }
  return undefined;
});
const partialOrder=computed(()=>!tail.value.ordered&&!!tail.value.thinking.trim()&&!!tail.value.text.trim());
const thoughtBlock=computed(()=>{
  if(partialOrder.value)return;
  const b=blocks.value.at(-1);
  return tail.value.thinking.trim()&&b&&b.kind!=="item"&&!(b.kind==="tools"&&b.flat)?b.key:undefined;
});
const attached=computed(()=>!!thoughtBlock.value||!!(readOwner?.value&&!readOwner.value.pendingElsewhere&&
  !blocks.value.length&&canAttachThought(p.model)));
const separateThought=computed(()=>!attached.value&&!!tail.value.thinking.trim());
const roster=useTurnRoster();
const dispatches=computed(()=>threadPlacement(blocks.value,
  roster?.rows(p.model.sessionId,p.model.runId??undefined)??[],false,true,!p.model.embedded&&!p.model.loading,false).dispatchCards);
const waiting=computed(()=>!tail.value.text&&!tail.value.thinking.trim());
const start=computed(()=>{
  const time=p.model.turns.find(t=>t.id===p.model.runId)?.started_at;
  const stamp=time?parseServerTime(time):0;
  // 与旧版一致：服务端没有给出开始时间，不用组件挂载时间假造“已工作 n 秒”。
  return stamp>0?stamp:undefined;
});
const status=computed(()=>{
  const m=p.model;
  if(m.approvals?.length)return m.en?"Waiting for confirmation…":"等待确认…";
  if(m.status)return m.status;
  return !waiting.value?(m.en?"Processing…":"处理中…"):(m.en?"Waiting for response…":"等待响应…");
});
</script>

<template>
  <div class="turn-group turn-flow streaming-tail ntr-tail" data-live-renderer="vue">
    <p v-if="partialOrder" class="ntr-hint" role="status">当前仅有思考与正文快照，两者的交错顺序未获核实。</p>
    <p v-if="model.toolTrimmed" class="ntr-hint" role="status">较早的实时工具预览已超出上限，完整记录以本轮实际归档为准。</p>
    <template v-for="block in blocks" :key="block.key">
      <TurnThreadCard v-if="dispatches.has(block.key)" v-bind="dispatches.get(block.key)!"
        @open="roster?.open(model.sessionId,model.runId??undefined,dispatches.get(block.key)!.row)"/>
      <NativeToolGroup v-else-if="block.kind!=='item'" :model="model" live-feed
        :live-tail="block.key===lastToolBlockKey"
        :live-thinking="block.key===thoughtBlock ? tail.thinking : undefined"
        :groups="block.kind==='tools'?block.groups:undefined" :flat="block.kind==='tools'&&block.flat"
        :parts="block.kind==='mixed'?block.parts:undefined">
        <template #reasoning="{item}"><ThinkingRow :text="String(item.content.text)" :en="model.en"/></template>
      </NativeToolGroup>
      <ThinkingRow v-else-if="block.item.msg_type==='thinking'" :text="String(block.item.content.text)" :en="model.en"/>
      <NativeMessageEntry v-else-if="block.item.sender_type==='user'" :msg="block.item" :row="liveRow" :model="model"/>
      <div v-else class="turn-item turn-item-text"><div class="turn-agent-text">
        <Markup :source="rewriteDsmlForStream(String(block.item.content.text))" :model="model"/>
      </div></div>
    </template>

      <ThinkingRow v-if="separateThought" :text="tail.thinking" :en="model.en" live/>
      <div v-if="tail.text.trim()" class="turn-item turn-item-text">
        <div class="turn-agent-text"><Markup :source="rewriteDsmlForStream(tail.text)" :model="model" live/></div>
      </div>

    <div v-if="model.compactFailure" class="nlive-compact-warning" role="alert">
      <span>上下文压缩未完成</span><span>{{model.compactFailure}}</span>
    </div>
    <div v-if="model.compacting" class="tc-node compacting-node" role="status" aria-live="polite">
      <div class="tc-row compacting-row nlive-compact-row">
        <span class="tc-icon" aria-hidden="true">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor"
            stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
            <path d="M4 5v14M20 5v14M9 8l3 3 3-3M9 16l3-3 3 3" />
          </svg>
        </span>
        <span class="tc-verb text-shine">{{ model.en ? "Compacting context" : "正在压缩上下文" }}</span>
        <span v-if="model.compacting.usedTokens != null" class="tc-query">
          {{ model.en ? "Using " : "占用 " }}{{ model.compacting.usedTokens.toLocaleString() }} tokens{{ model.compacting.ratio != null ? `（${model.compacting.ratio}%）` : "" }}{{ model.compacting.contextWindow != null ? ` / ${model.compacting.contextWindow.toLocaleString()}` : "" }}
        </span>
      </div>
    </div>

    <RunStatusLine :label="status" :en="model.en" :start="start"/>
  </div>
</template>
<style scoped>
.nlive-compact-warning { display:grid; gap:4px; padding:8px 12px; color:var(--text-2); background:var(--bg-panel); border:1px solid var(--border); border-radius:var(--r-md); font-size:var(--fs-sm); line-height:1.55; overflow-wrap:anywhere; }
.nlive-compact-warning>span:first-child { color:var(--warning); font-weight:600; }
.nlive-compact-row { display:flex; align-items:center; gap:6px; color:var(--text-2); font-size:var(--fs-sm, 13px); line-height:1.5; }
.nlive-compact-row .tc-icon { display:inline-flex; flex:none; color:var(--text-3); }
.nlive-compact-row .tc-query { flex:0 1 auto; color:var(--text-3); font-variant-numeric:tabular-nums; }
</style>
