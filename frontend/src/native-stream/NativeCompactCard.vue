<script setup lang="ts">
import { computed, ref, watch } from "vue";
import { NButton, NCollapseTransition } from "naive-ui";
import type { MessageOut } from "@chatcoder/shared";
import CompactOriginals from "./CompactOriginals.vue";
import { compactTriggerText, readCompactMeta } from "../core/compactCard";
import { Markup } from "./markup";
import type { NativeTranscriptModel } from "./types";

const props = defineProps<{ msg: MessageOut; model: NativeTranscriptModel; hit?: number }>();
const en = computed(() => !!props.model.en);
const meta = computed(() => readCompactMeta(props.msg));
const receipt = computed(() => props.model.compactRestoreReceipt?.(props.msg.id, meta.value.compactionId));
const restored = computed(() => meta.value.restored || !!receipt.value?.verified);
const triggerLabel = computed(() => compactTriggerText(meta.value.trigger, restored.value, en.value));
const restoreDisabled = computed(() => !props.model.compactRestoreReceipt || !meta.value.compactionId ||
  props.msg.session_id !== props.model.sessionId || !!receipt.value?.busy ||
  (!receipt.value && (props.model.running || props.model.disabled || props.model.localSendOnly)));

const open=ref(false),summaryOpen=ref(false);
const post=computed(()=>Number(props.msg.content?.post_compact_tokens)||0);
watch(()=>[props.msg.session_id,props.msg.id,meta.value.compactionId,restored.value],()=>{open.value=false;summaryOpen.value=false;});

async function restore() {
  const cid = meta.value.compactionId;
  const sid = props.msg.session_id;
  if (restoreDisabled.value || restored.value || !cid || sid <= 0) return;
  await props.model.onAction("restore-compaction", {sessionId:sid,compactionId:cid,messageId:props.msg.id});
}
</script>

<template>
  <!-- plan-pack23：折叠态对齐参考图极简低噪单行「上下文已自动压缩」，统计与操作收进展开抽屉。 -->
  <section class="ncc-card" :class="{ 'is-open': open, 'is-restored': restored }" data-compact-card="vue"
    :data-message-id="msg.id" :data-find-hit="hit === msg.id || undefined" tabindex="-1">
    <button type="button" class="tc-row has-output tc-process-head ncc-head" :class="{ expanded: open }"
      :aria-expanded="open" @click="open=!open">
      <span class="tc-icon" aria-hidden="true">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 12h16M12 3v5m-3-3 3 3 3-3M12 21v-5m-3 3 3-3 3 3" />
        </svg>
      </span>
      <span class="tc-verb">{{ en ? (restored ? "Restore" : "Compact") : (restored ? "还原" : "压缩") }}</span>
      <span class="tc-sep" aria-hidden="true">·</span>
      <span class="tc-explore-summary">{{ restored
        ? (en ? "Context restored" : "上下文已还原")
        : meta.trigger==="manual" ? "上下文已手动压缩" : (en ? "Context auto-compacted" : "上下文已自动压缩") }}</span>
      <span class="tc-chevron" :class="{ open }" aria-hidden="true">
        <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor"
          stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="m9 6 6 6-6 6" />
        </svg>
      </span>
    </button>

    <NCollapseTransition :show="open">
      <div class="ncc-body">
        <div class="ncc-meta">
          <span v-if="meta.index > 0">#{{ meta.index }}</span>
          <span class="ncc-trigger">{{ triggerLabel }}</span>
          <span v-if="meta.shadowedCount > 0">
            {{ en ? `${meta.shadowedCount} msgs` : `${meta.shadowedCount} 条消息` }}
          </span>
          <span v-if="meta.savedTokens > 0">
            {{ en ? `Saved ${meta.savedTokens.toLocaleString()} tokens` : `节省 ${meta.savedTokens.toLocaleString()} tokens` }}
          </span>
          <span v-if="post>0">压缩后约 {{post.toLocaleString()}} tokens</span>
          <span v-if="meta.sessionMemoryCount > 0">
            {{ en
              ? `Archived ${meta.sessionMemoryCount} memory entries`
              : `已归档 ${meta.sessionMemoryCount} 条会话记忆（可用 memory_search 检索）` }}
          </span>
        </div>

        <div class="ncc-actions">
          <button v-if="meta.summaryText" type="button" class="btn btn-xs btn-secondary" :aria-expanded="summaryOpen"
            @click="summaryOpen=!summaryOpen">{{summaryOpen?"收起摘要":"查看压缩摘要"}}</button>
          <NButton v-if="!restored&&model.compactRestoreReceipt" size="tiny" :loading="receipt?.busy" :disabled="restoreDisabled" @click="void restore()">
            {{ receipt ? (en ? "Check restore status" : "重新核对还原状态")
              : (en ? "Restore compacted messages" : "还原被压缩消息") }}
          </NButton>
          <span v-if="receipt && !receipt.busy" class="ncc-alert" role="status">
            {{ receipt.acknowledged ? (en ? "Restore accepted; confirmation pending." : "已提交还原，结果待核对。")
              : (en ? "Restore outcome unknown; checking will not resend it." : "还原结果未确认，核对不会重新提交。") }}
          </span>
        </div>

        <NCollapseTransition :show="summaryOpen">
          <div class="ncc-summary"><Markup v-if="meta.summaryText" :source="meta.summaryText" :model="model" :archive="msg" /></div>
        </NCollapseTransition>

        <CompactOriginals v-if="meta.compactionId && msg.session_id===model.sessionId"
          :key="msg.session_id+':'+meta.compactionId" :sid="msg.session_id" :cid="meta.compactionId" :active="open"/>
      </div>
    </NCollapseTransition>
  </section>
</template>

<style scoped>
.ncc-card {
  box-sizing: border-box;
  margin-block: var(--flow-gap, 4px);
  line-height: 1.5;
  contain: layout style paint;
}
.ncc-head {
  /* plan-fix19-24：完全复用周围工具调用行 tc-row / tc-process-head 排版与字号层级。 */
  margin: 0;
}
.ncc-trigger {
  color: var(--text-2, inherit);
  font-size: 12px;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--bg-hover, color-mix(in srgb, currentColor 6%, transparent));
}
.ncc-body {
  display: grid;
  grid-template-columns:minmax(0,1fr);
  gap: 8px;
  margin-top: 6px;
  padding: 10px 12px 12px;
  border-radius: var(--r-lg);
  border: 1px solid var(--border, ButtonBorder);
  background: var(--bg-panel, var(--surface-inset, Canvas));
}
.ncc-meta {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px 12px;
  color: var(--text-2, inherit);
  font-size: var(--fs-sm, 12px);
  font-variant-numeric: tabular-nums;
}
.ncc-actions { display: flex; align-items: center; flex-wrap: wrap; gap: 4px; }
.ncc-summary { line-height:1.6; overflow-wrap:anywhere; min-width:0; }
.ncc-summary :deep(:is(h1,h2,h3)) { margin-block:8px 4px; font-size:14px; line-height:1.5; }
.ncc-alert { color: var(--danger, currentColor); font-size: var(--fs-sm, 13px); line-height: 1.45; }
</style>
