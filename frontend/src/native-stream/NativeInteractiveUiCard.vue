<script setup lang="ts">
/** plan-1223-parity-fixes-1：纯 Vue 3 present_ui 交互卡片（多版式切换/并排对比、单多选持久化、源码折叠、大窗预览、决策底栏与桥接回传）。 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { NButton, NCollapseTransition, NInput, NModal, NTooltip } from "naive-ui";
import { GLYPHS } from "../../../client/src/components/iconkit/glyphs";
import Glyph from "../design/atoms/Glyph.vue";
import NativeCodeBlock from "./NativeCodeBlock.vue";
import NativeSandboxFrame from "./NativeSandboxFrame.vue";
import {
  buildUiSelectionDetail, getSavedUiSelection, KIND_SUB_LABEL, normalizeUiPayload,
  summarizeBridgeAction, writeSavedUiSelection, type PersistedUiSelection, type UiVariant,
} from "./interactiveUi";
import { data, extractArgs, type Group } from "./tools";
import type { NativeTranscriptModel } from "./types";

const props = defineProps<{ group: Group; model: NativeTranscriptModel; live?: boolean }>();

const storageKey = computed(() =>
  JSON.stringify([
    props.model.sessionId,
    props.group.first?.session_id ?? props.group.reply?.session_id ?? null,
    props.group.first?.created_at ?? null,
    props.group.first?.id ?? props.group.reply?.id ?? null,
    props.group.key,
  ]),
);

const payload = computed(() => {
  const reply = data(props.group.reply?.content ?? props.group.extra);
  const replyData = data(reply.data);
  const input = data(props.group.first?.content);
  const args = extractArgs(input.args ?? input.arguments ?? reply.args ?? reply.args_preview);
  return (
    normalizeUiPayload(replyData.ui_payload)
    ?? normalizeUiPayload(reply.ui_payload)
    ?? normalizeUiPayload(replyData)
    ?? normalizeUiPayload(args)
  );
});

const failed = computed(() => {
  const reply = data(props.group.reply?.content ?? props.group.extra);
  return reply.ok === false && !payload.value;
});
const errText = computed(() => {
  const reply = data(props.group.reply?.content ?? props.group.extra);
  return String(reply.error || reply.output || reply.output_preview || "交互界面生成失败").trim();
});

const savedState = ref<PersistedUiSelection>({ checkedIds: [], note: "", submitted: null, updatedAt: 0 });
const layout = ref<"tabs" | "grid">("tabs");
const viewingId = ref("");
const showSource = ref(false);
const modalOpen = ref(false);
const modalCopied = ref(false);
const sending = ref(false);
const stageOverflow = ref(false);
const bridgeMsg = ref<{ action: string; raw: unknown; summary: string } | null>(null);
let copyTimer = 0;
onBeforeUnmount(() => window.clearTimeout(copyTimer));

function updateSaved(updater: (prev: PersistedUiSelection) => PersistedUiSelection) {
  const next = { ...updater(savedState.value), updatedAt: Date.now() };
  savedState.value = next;
  writeSavedUiSelection(storageKey.value, next);
}

watch(storageKey, (key) => {
  savedState.value = getSavedUiSelection(key) ?? { checkedIds: [], note: "", submitted: null, updatedAt: 0 };
  showSource.value = false;
  bridgeMsg.value = null;
}, { immediate: true });

watch(() => payload.value?.layout, (next) => {
  if (next) layout.value = next;
}, { immediate: true });

watch([payload, () => savedState.value.checkedIds], ([p, checked]) => {
  if (!p) return;
  if (viewingId.value && p.variants.some((v) => v.id === viewingId.value)) return;
  viewingId.value = checked.find((id) => p.variants.some((v) => v.id === id)) ?? p.variants[0]?.id ?? "";
}, { immediate: true });

watch([viewingId, layout], () => { stageOverflow.value = false; });

const variants = computed(() => payload.value?.variants ?? []);
const current = computed<UiVariant | undefined>(() => variants.value.find((v) => v.id === viewingId.value) ?? variants.value[0]);
const isMulti = computed(() => variants.value.length > 1);
const sel = computed(() => payload.value?.selection ?? { enabled: false, mode: "single" as const, confirm_label: "选定并继续", allow_note: true });
const submitted = computed(() => savedState.value.submitted ?? null);

const effectiveCheckedIds = computed(() => {
  const valid = savedState.value.checkedIds.filter((id) => variants.value.some((v) => v.id === id));
  if (sel.value.enabled && sel.value.mode === "single" && !submitted.value) {
    return valid.length > 0 ? [valid[0]] : current.value ? [current.value.id] : [];
  }
  return valid;
});
const checkedSet = computed(() => new Set(effectiveCheckedIds.value));
const chosenVariants = computed(() => variants.value.filter((v) => checkedSet.value.has(v.id)));
const currentChecked = computed(() => !!current.value && checkedSet.value.has(current.value.id));

const metaSub = computed(() => {
  if (!payload.value) return "";
  if (isMulti.value) {
    return `${variants.value.length} 套版式${sel.value.enabled ? (sel.value.mode === "multiple" ? " · 多选" : " · 单选") : ""}`;
  }
  return KIND_SUB_LABEL[payload.value.kind];
});

const primaryConfirmText = computed(() => {
  if (sel.value.confirm_label !== "选定并继续") return sel.value.confirm_label;
  if (sel.value.mode === "single" && chosenVariants.value.length === 1) {
    return `选用「${chosenVariants.value[0].label}」并继续`;
  }
  return "选定并继续";
});

const kindGlyph = computed(() => {
  const k = payload.value?.kind;
  if (k === "comparison") return GLYPHS.appstore;
  if (k === "chart") return GLYPHS.barChart;
  if (k === "diagram") return GLYPHS.partition;
  return GLYPHS.highlight;
});

function toggleVariantCheck(vid: string) {
  if (submitted.value) return;
  updateSaved((prev) => {
    if (sel.value.mode === "single") return { ...prev, checkedIds: [vid] };
    const has = prev.checkedIds.includes(vid);
    return { ...prev, checkedIds: has ? prev.checkedIds.filter((x) => x !== vid) : [...prev.checkedIds, vid] };
  });
  viewingId.value = vid;
}

function handleVariantTabClick(vid: string) {
  viewingId.value = vid;
  if (!sel.value.enabled || submitted.value) return;
  if (sel.value.mode === "multiple") {
    toggleVariantCheck(vid);
  } else {
    updateSaved((prev) => ({ ...prev, checkedIds: [vid] }));
  }
}

function buildRefPayload() {
  const p = payload.value!;
  return {
    kind: "ui-selection" as const,
    value: `${p.title} · ${chosenVariants.value.map((v) => v.id).join("+")}`,
    label: chosenVariants.value.map((v) => v.label).join("、"),
    detail: buildUiSelectionDetail(p, chosenVariants.value, props.group.key),
  };
}

function handleFillComposer() {
  if (!payload.value || !chosenVariants.value.length || sending.value) return;
  const refOut = buildRefPayload();
  void props.model.onAction("ui-fill", {
    sessionId: props.model.sessionId,
    ref: refOut,
    note: savedState.value.note.trim(),
  });
}

async function handleConfirmAndContinue() {
  if (!payload.value || !chosenVariants.value.length || sending.value) return;
  sending.value = true;
  try {
    const refOut = buildRefPayload();
    const note = savedState.value.note.trim();
    const labels = chosenVariants.value.map((v) => v.label);
    const userPrompt = note || `就按选定的「${labels.join("、")}」方案继续完善并实现。`;
    const suffix = `已选交互方案：${refOut.label}（${refOut.value}）`;
    const ok = await props.model.onAction("ui-confirm", {
      sessionId: props.model.sessionId,
      text: `${userPrompt}\n\n${suffix}`,
      refs: [refOut],
    });
    if (ok === true) {
      updateSaved((prev) => ({
        ...prev,
        submitted: { ids: chosenVariants.value.map((v) => v.id), labels, note },
      }));
    }
  } finally {
    sending.value = false;
  }
}

async function handleSendBridge() {
  if (!payload.value || !current.value || !bridgeMsg.value || sending.value) return;
  const curBridge = bridgeMsg.value;
  sending.value = true;
  try {
    let jsonText = "";
    try { jsonText = JSON.stringify(curBridge.raw); } catch { jsonText = String(curBridge.raw ?? ""); }
    const prompt = `基于交互界面「${payload.value.title}」（${current.value.label}）触发的动作 ${curBridge.action || "interact"}：${curBridge.summary}`
      + (jsonText && jsonText !== "{}" ? `\n参数：\`${jsonText.slice(0, 600)}\`` : "");
    const ok = await props.model.onAction("ui-confirm", {
      sessionId: props.model.sessionId,
      text: prompt,
      refs: [],
    });
    if (ok === true && bridgeMsg.value === curBridge) bridgeMsg.value = null;
  } finally {
    sending.value = false;
  }
}

function handleSandboxAction(action: string, raw: unknown) {
  bridgeMsg.value = { action, raw, summary: summarizeBridgeAction(action, raw) };
}

function copyModalSource() {
  if (!current.value?.html) return;
  void navigator.clipboard?.writeText(current.value.html).then(() => {
    modalCopied.value = true;
    window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => { modalCopied.value = false; }, 1600);
  }).catch(() => {});
}
</script>

<template>
  <div v-if="failed" class="niui-card niui-error-bar" role="alert">{{ errText }}</div>
  <div v-else-if="!payload || !current" class="niui-card niui-skeleton" :aria-busy="live">
    <span>{{ live ? (model.en ? "Generating interactive preview…" : "正在生成可交互界面…") : (model.en ? "Loading interactive preview…" : "正在加载交互界面…") }}</span>
  </div>
  <article v-else class="niui-card" :aria-label="payload.title">
    <header class="niui-head">
      <div class="niui-head-left">
        <span class="niui-head-icon" aria-hidden="true"><Glyph :path="kindGlyph" :size="14" /></span>
        <strong class="niui-head-title">{{ payload.title }}</strong>
        <span class="niui-head-kind">{{ metaSub }}</span>
      </div>
      <div class="niui-head-tools">
        <div v-if="isMulti" class="niui-seg" role="tablist" aria-label="版式排列方式">
          <button type="button" role="tab" class="niui-seg-btn" :class="{ 'is-active': layout === 'tabs' }"
            :aria-selected="layout === 'tabs'" @click="layout = 'tabs'">单览</button>
          <button type="button" role="tab" class="niui-seg-btn" :class="{ 'is-active': layout === 'grid' }"
            :aria-selected="layout === 'grid'" @click="layout = 'grid'">并排</button>
        </div>
        <NTooltip placement="top">
          <template #trigger>
            <button type="button" class="btn btn-xs btn-ghost btn-icon-only" :class="{ 'is-active': showSource }"
              :aria-label="showSource ? '收起源码' : '查看源码'" :aria-expanded="showSource" @click="showSource = !showSource">
              <Glyph :path="GLYPHS.code" :size="14" />
            </button>
          </template>
          {{ showSource ? "收起源码" : "查看源码" }}
        </NTooltip>
        <NTooltip placement="top">
          <template #trigger>
            <button type="button" class="btn btn-xs btn-ghost btn-icon-only" aria-label="大窗查看" @click="modalOpen = true">
              <Glyph :path="GLYPHS.expandAlt" :size="14" />
            </button>
          </template>
          大窗查看
        </NTooltip>
      </div>
    </header>

    <div v-if="isMulti && layout === 'tabs'" class="niui-tab-bar" role="tablist" aria-label="切换预览版式">
      <button
        v-for="v in variants"
        :key="v.id"
        type="button"
        role="tab"
        class="niui-variant-pill"
        :class="{ 'is-viewing': v.id === current.id, 'is-picked': checkedSet.has(v.id) }"
        :aria-selected="v.id === current.id"
        @click="handleVariantTabClick(v.id)"
      >
        <span v-if="sel.enabled && !submitted" class="niui-pick-dot" :class="{ 'is-radio': sel.mode === 'single' }" aria-hidden="true">
          <Glyph v-if="checkedSet.has(v.id)" :path="GLYPHS.check" :size="9" />
        </span>
        <span>{{ v.label }}</span>
      </button>
    </div>

    <div class="niui-stage" :class="{ 'is-overflowing': stageOverflow && (layout === 'tabs' || !isMulti) }">
      <template v-if="layout === 'tabs' || !isMulti">
        <NativeSandboxFrame
          :key="current.id"
          :html="current.html"
          :cache-key="`${group.key}:${current.id}`"
          :min-height="current.height ? Math.min(240, current.height) : 96"
          :max-height="680"
          :title="`${payload.title} · ${current.label}`"
          @action="handleSandboxAction"
          @overflow-change="stageOverflow = $event"
        />
        <div v-if="stageOverflow" class="niui-overflow-fade">
          <button type="button" class="btn btn-xs btn-secondary" @click="modalOpen = true">大窗查看完整内容</button>
        </div>
      </template>
      <div v-else class="niui-grid">
        <div v-for="v in variants" :key="v.id" class="niui-grid-cell" :class="{ 'is-checked': checkedSet.has(v.id) }">
          <div class="niui-grid-head">
            <button
              v-if="sel.enabled && !submitted"
              type="button"
              class="niui-grid-pick"
              :class="{ 'is-checked': checkedSet.has(v.id) }"
              :aria-pressed="checkedSet.has(v.id)"
              @click="toggleVariantCheck(v.id)"
            >
              <span class="niui-pick-dot" :class="{ 'is-radio': sel.mode === 'single' }" aria-hidden="true">
                <Glyph v-if="checkedSet.has(v.id)" :path="GLYPHS.check" :size="9" />
              </span>
              <span class="niui-grid-label">{{ v.label }}</span>
            </button>
            <span v-else class="niui-grid-label">{{ v.label }}</span>
            <NTooltip placement="top">
              <template #trigger>
                <button type="button" class="btn btn-xs btn-ghost btn-icon-only" :aria-label="`大窗查看 ${v.label}`"
                  @click="viewingId = v.id; modalOpen = true">
                  <Glyph :path="GLYPHS.expandAlt" :size="13" />
                </button>
              </template>
              大窗查看此版式
            </NTooltip>
          </div>
          <NativeSandboxFrame
            :html="v.html"
            :cache-key="`${group.key}:grid:${v.id}`"
            :min-height="v.height ? Math.min(200, v.height) : 96"
            :max-height="380"
            :title="`${payload.title} · ${v.label}`"
            @action="handleSandboxAction"
          />
          <div v-if="v.summary" class="niui-grid-note">{{ v.summary }}</div>
        </div>
      </div>
    </div>

    <div v-if="(layout === 'tabs' || !isMulti) && (current.summary || payload.description)" class="niui-caption">
      {{ current.summary || payload.description }}
    </div>

    <NCollapseTransition :show="showSource">
      <div class="niui-source-wrap">
        <NativeCodeBlock :source="current.html" language="html" :en="model.en" />
      </div>
    </NCollapseTransition>

    <NCollapseTransition :show="!!bridgeMsg">
      <div v-if="bridgeMsg" class="niui-bridge-strip">
        <span class="niui-bridge-text">{{ bridgeMsg.summary }}</span>
        <div class="niui-actions">
          <NButton size="tiny" quaternary :disabled="sending" @click="bridgeMsg = null">忽略</NButton>
          <NButton size="tiny" type="primary" :loading="sending" @click="void handleSendBridge()">发给 AI</NButton>
        </div>
      </div>
    </NCollapseTransition>

    <template v-if="sel.enabled">
      <div v-if="submitted" class="niui-done-strip">
        <span class="niui-done-label">
          <Glyph :path="GLYPHS.check" :size="13" />
          <span>已选定：{{ submitted.labels.join("、") }}{{ submitted.note ? `（${submitted.note}）` : "" }}</span>
        </span>
        <NButton size="tiny" secondary @click="updateSaved(prev => ({ ...prev, submitted: null }))">重新选择</NButton>
      </div>
      <div v-else class="niui-decide-dock">
        <span v-if="sel.mode === 'multiple'" class="niui-picked-badge">
          已选 <strong>{{ chosenVariants.length ? chosenVariants.map(v => v.label).join("、") : "未选择" }}</strong>
        </span>
        <NInput
          v-if="sel.allow_note"
          size="small"
          class="niui-note-input"
          :value="savedState.note"
          placeholder="可选：补充调整意见（如：把主色换成深灰）…"
          :input-props="{ 'aria-label': '补充调整意见' }"
          @update:value="val => updateSaved(prev => ({ ...prev, note: val }))"
        />
        <div class="niui-actions">
          <NButton size="small" secondary :disabled="!chosenVariants.length || sending" @click="handleFillComposer">
            填入输入框
          </NButton>
          <NButton size="small" type="primary" :disabled="!chosenVariants.length" :loading="sending" @click="void handleConfirmAndContinue()">
            {{ primaryConfirmText }}
          </NButton>
        </div>
      </div>
    </template>

    <NModal
      v-model:show="modalOpen"
      preset="card"
      :mask-closable="true"
      :close-on-esc="true"
      :style="{ width: 'min(1280px, 94vw)', maxHeight: '90vh' }"
      class="niui-modal"
    >
      <template #header>
        <div class="niui-modal-head">
          <span class="niui-head-kind">{{ KIND_SUB_LABEL[payload.kind] }}</span>
          <strong>{{ payload.title }}{{ isMulti ? ` · ${current.label}` : "" }}</strong>
        </div>
      </template>
      <template #header-extra>
        <div class="niui-actions">
          <button
            v-if="sel.enabled && !submitted && sel.mode === 'multiple'"
            type="button"
            class="btn btn-xs"
            :class="currentChecked ? 'btn-primary' : 'btn-secondary'"
            :aria-pressed="currentChecked"
            @click="toggleVariantCheck(current.id)"
          >
            {{ currentChecked ? "已勾选此版式" : "勾选此版式" }}
          </button>
          <NTooltip placement="bottom">
            <template #trigger>
              <button type="button" class="btn btn-xs btn-ghost btn-icon-only" :aria-label="modalCopied ? '已复制源码' : '复制当前源码'" @click="copyModalSource">
                <Glyph :path="modalCopied ? GLYPHS.check : GLYPHS.copy" :size="14" />
              </button>
            </template>
            {{ modalCopied ? "已复制到剪贴板" : "复制当前源码" }}
          </NTooltip>
        </div>
      </template>

      <div v-if="isMulti" class="niui-tab-bar niui-modal-tabs" role="tablist" aria-label="大窗切换版式">
        <button
          v-for="v in variants"
          :key="v.id"
          type="button"
          role="tab"
          class="niui-variant-pill"
          :class="{ 'is-viewing': v.id === current.id, 'is-picked': checkedSet.has(v.id) }"
          :aria-selected="v.id === current.id"
          @click="handleVariantTabClick(v.id)"
        >
          <span v-if="sel.enabled && !submitted" class="niui-pick-dot" :class="{ 'is-radio': sel.mode === 'single' }" aria-hidden="true">
            <Glyph v-if="checkedSet.has(v.id)" :path="GLYPHS.check" :size="9" />
          </span>
          <span>{{ v.label }}</span>
        </button>
      </div>
      <div class="niui-modal-stage">
        <NativeSandboxFrame
          :key="`modal:${current.id}`"
          :html="current.html"
          :fill-height="true"
          :flush="false"
          :title="`${payload.title} · 大窗预览`"
          @action="handleSandboxAction"
        />
      </div>

      <template v-if="sel.enabled && !submitted" #footer>
        <div class="niui-modal-footer">
          <span class="niui-picked-badge">
            已选 <strong>{{ chosenVariants.length ? chosenVariants.map(v => v.label).join("、") : "未选择" }}</strong>
          </span>
          <div class="niui-actions">
            <NButton size="small" secondary :disabled="!chosenVariants.length || sending" @click="handleFillComposer(); modalOpen = false">
              填入输入框
            </NButton>
            <NButton size="small" type="primary" :disabled="!chosenVariants.length" :loading="sending" @click="modalOpen = false; void handleConfirmAndContinue()">
              {{ primaryConfirmText }}
            </NButton>
          </div>
        </div>
      </template>
    </NModal>
  </article>
</template>

<style scoped>
.niui-card {
  margin: 8px 0;
  border: 1px solid var(--border);
  border-radius: var(--r-lg, 12px);
  background: var(--bg-panel);
  overflow: hidden;
  line-height: 1.5;
}
.niui-error-bar {
  padding: 10px 12px;
  color: var(--error);
  font-size: 13px;
}
.niui-skeleton {
  padding: 14px 12px;
  color: var(--text-3);
  font-size: 12.5px;
}
.niui-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
}
.niui-head-left {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}
.niui-head-icon {
  display: inline-flex;
  color: var(--text-2);
  flex: none;
}
.niui-head-title {
  font-size: 13px;
  font-weight: 600;
  color: var(--text-1);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.niui-head-kind {
  flex: none;
  padding: 1px 7px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border);
  color: var(--text-2);
  font-size: 11px;
  line-height: 1.4;
}
.niui-head-tools,
.niui-actions {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex: none;
}
.niui-seg {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  border-radius: var(--r-md, 8px);
  background: var(--bg-elevated);
  border: 1px solid var(--border);
}
.niui-seg-btn {
  padding: 2px 8px;
  border: none;
  border-radius: var(--r-md, 8px);
  background: transparent;
  color: var(--text-2);
  font-size: 11.5px;
  line-height: 1.4;
  cursor: pointer;
  transition: background-color var(--dur-fast, 120ms), color var(--dur-fast, 120ms);
}
.niui-seg-btn:hover { color: var(--text-1); }
.niui-seg-btn.is-active {
  background: var(--bg-active);
  color: var(--text-1);
  font-weight: 500;
}
.niui-tab-bar {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-panel);
}
.niui-variant-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 10px;
  border-radius: 999px;
  border: 1px solid var(--border);
  background: var(--bg-elevated);
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.4;
  cursor: pointer;
  transition: background-color var(--dur-fast, 120ms), border-color var(--dur-fast, 120ms), color var(--dur-fast, 120ms);
}
.niui-variant-pill:hover {
  background: var(--bg-hover);
  color: var(--text-1);
}
.niui-variant-pill.is-viewing,
.niui-variant-pill.is-picked {
  background: var(--bg-active);
  border-color: var(--color-border-hover, var(--border));
  color: var(--text-1);
  font-weight: 500;
}
.niui-pick-dot {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 14px;
  height: 14px;
  border-radius: var(--r-sm, 4px);
  border: 1px solid var(--text-3);
  color: var(--text-1);
  flex: none;
}
.niui-pick-dot.is-radio { border-radius: 999px; }
.niui-stage {
  position: relative;
  background: var(--bg-main);
}
.niui-overflow-fade {
  position: absolute;
  inset: auto 0 0 0;
  display: flex;
  justify-content: center;
  padding: 18px 12px 10px;
  background: linear-gradient(to bottom, transparent, var(--bg-panel) 70%);
}
.niui-grid {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(260px, 1fr));
  gap: 10px;
  padding: 10px;
}
.niui-grid-cell {
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border);
  border-radius: var(--r-md, 8px);
  background: var(--bg-panel);
  overflow: hidden;
}
.niui-grid-cell.is-checked {
  border-color: var(--text-2);
}
.niui-grid-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 6px 8px;
  border-bottom: 1px solid var(--border);
  background: var(--bg-elevated);
}
.niui-grid-pick {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  border: none;
  background: transparent;
  color: var(--text-1);
  font-size: 12px;
  cursor: pointer;
  padding: 0;
}
.niui-grid-label {
  font-size: 12px;
  font-weight: 500;
  color: var(--text-1);
}
.niui-grid-note,
.niui-caption {
  padding: 8px 12px;
  border-top: 1px solid var(--border);
  color: var(--text-2);
  font-size: 12px;
  line-height: 1.5;
}
.niui-source-wrap {
  padding: 8px 12px;
  border-top: 1px solid var(--border);
  background: var(--bg-main);
}
.niui-bridge-strip,
.niui-done-strip,
.niui-decide-dock,
.niui-modal-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
  padding: 8px 12px;
  border-top: 1px solid var(--border);
  background: var(--bg-panel);
}
.niui-bridge-text,
.niui-done-label,
.niui-picked-badge {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: 12.5px;
  color: var(--text-2);
  line-height: 1.4;
}
.niui-note-input {
  flex: 1 1 200px;
  min-width: 160px;
}
.niui-modal-head {
  display: inline-flex;
  align-items: center;
  gap: 8px;
}
.niui-modal-tabs {
  margin: -4px 0 8px;
  border-radius: var(--r-md, 8px);
  border: 1px solid var(--border);
}
.niui-modal-stage {
  height: min(68vh, 720px);
  border: 1px solid var(--border);
  border-radius: var(--r-md, 8px);
  overflow: hidden;
  background: var(--bg-main);
}
</style>
