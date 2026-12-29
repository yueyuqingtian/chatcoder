<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";
import { NButton, NTooltip } from "naive-ui";
import { api } from "../../../client/src/api/client";
import { GLYPHS } from "../../../client/src/components/iconkit/glyphs";
import Glyph from "../design/atoms/Glyph.vue";
import { Markup } from "./markup";
import type { Row } from "./records";
import type { NativeTranscriptModel } from "./types";
import { markPlanRead, read } from "./decisionDraft";
import { writeClipboardText } from "../core/clipboard";

const props = defineProps<{ model: NativeTranscriptModel; row: Row }>();
const sending = ref(false);
const copied = ref(false);
const docContent = ref("");
const isOverflowing = ref(false);
const previewRef = useTemplateRef<HTMLElement>("previewRef");
let copyTimer = 0;

const turn = computed(() => props.row.turn);
const planMessages = computed(() =>
  props.row.items.filter((m) => m.msg_type === "plan" && m.session_id === props.model.sessionId),
);

const path = computed(() => {
  const t = turn.value;
  if (!t || t.session_id !== props.model.sessionId) return "";
  const fromTurn = read(t.plan_doc_path);
  if (fromTurn) return fromTurn;
  for (let i = planMessages.value.length - 1; i >= 0; i--) {
    const p = read(planMessages.value[i].content?.plan_doc_path);
    if (p) return p;
  }
  if (t.status === "awaiting_confirmation" || t.plan_status) {
    return `ai/chatcoder-plan-${t.session_id}-${t.id}.md`;
  }
  return "";
});

const projectId = computed(() => {
  for (let i = planMessages.value.length - 1; i >= 0; i--) {
    const pid = planMessages.value[i].content?.plan_project_id;
    if (typeof pid === "number" && pid > 0) return pid;
  }
  return props.model.projectId ?? null;
});

type PlanState = "planning" | "awaiting" | "confirmed" | "cancelled" | "superseded" | "idle";
const STATUS_META: Record<Exclude<PlanState, "idle">, { label: string; labelEn: string; tone: "info" | "warning" | "success" | "neutral" }> = {
  planning: { label: "规划中", labelEn: "Planning", tone: "info" },
  awaiting: { label: "待确认", labelEn: "Awaiting confirmation", tone: "warning" },
  confirmed: { label: "已确认执行", labelEn: "Confirmed", tone: "success" },
  cancelled: { label: "已调整", labelEn: "Adjusted", tone: "neutral" },
  superseded: { label: "已被新方案取代", labelEn: "Superseded", tone: "neutral" },
};

const planState = computed<PlanState>(() => {
  const t = turn.value;
  if (!t) return "idle";
  const msgStatus = [...planMessages.value].reverse().map((m) => read(m.content?.plan_status)).find(Boolean) || "";
  const st = t.plan_status || msgStatus;
  if (t.status === "awaiting_confirmation" || st === "proposed") return "awaiting";
  if (st === "confirmed") return "confirmed";
  if (st === "cancelled") return "cancelled";
  if (st === "superseded") return "superseded";
  if (props.model.running && props.model.runId === t.id && path.value) return "planning";
  return path.value ? "confirmed" : "idle";
});

const statusMeta = computed(() => (planState.value === "idle" ? null : STATUS_META[planState.value]));
const visible = computed(() => !!turn.value && turn.value.session_id === props.model.sessionId && (!!path.value || planMessages.value.length > 0));
const isAwaiting = computed(() => planState.value === "awaiting" && !turn.value?.inherited && turn.value?.status === "awaiting_confirmation");
const disabled = computed(() => !isAwaiting.value || sending.value || !!props.model.disabled || !!props.model.loading || !!props.model.running);

function cleanPlanDoc(md: string): string {
  return md.replace(/<!--[\s\S]*?(?:-->|$)/g, "").replace(/^\s+/, "");
}

const displayMarkdown = computed(() => {
  const cleaned = cleanPlanDoc(docContent.value);
  if (cleaned) return cleaned;
  return path.value
    ? `已在 \`${path.value}\` 生成方案文档，点击「查看完整计划」可在右侧面板预览。`
    : "方案文档已生成。";
});

watch(
  [projectId, path, () => turn.value?.status, () => props.model.running],
  ([pid, docPath], _, cleanup) => {
    if (!pid || !docPath) return;
    let active = true;
    cleanup(() => { active = false; });
    api.readProjectFile(pid, docPath)
      .then((res) => {
        if (active && typeof res?.content === "string") docContent.value = res.content;
      })
      .catch(() => {});
  },
  { immediate: true },
);

watch(
  displayMarkdown,
  async () => {
    await nextTick();
    const el = previewRef.value;
    if (!el) return;
    isOverflowing.value = el.scrollHeight > el.clientHeight + 1;
  },
  { immediate: true },
);

onBeforeUnmount(() => {
  window.clearTimeout(copyTimer);
});

function openPlan(event: MouseEvent) {
  const t = turn.value;
  const href = path.value;
  if (!event.isTrusted || !href || !t || props.model.embedded) return;
  const receipts = props.row.items.filter(
    (m) =>
      m.id > 0 &&
      m.session_id === t.session_id &&
      m.turn_id === t.id &&
      m.thread_id == null &&
      m.sender_type === "system" &&
      m.msg_type === "plan" &&
      m.content?.plan_status === "proposed" &&
      m.content.plan_doc_path === href,
  );
  const c = receipts.length === 1 ? receipts[0].content : undefined;
  markPlanRead(
    c && typeof c.plan_project_id === "number" && typeof c.plan_sha256 === "string"
      ? { session: t.session_id, turn: t.id, project: c.plan_project_id, path: href, digest: c.plan_sha256 }
      : undefined,
  );
  void props.model.onAction("open", { sessionId: t.session_id, href });
}

async function copyPlan() {
  const ok = await writeClipboardText(cleanPlanDoc(docContent.value) || path.value);
  if (ok) {
    copied.value = true;
    window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => { copied.value = false; }, 1500);
  }
}

async function decide(accepted: boolean) {
  const t = turn.value;
  const m = props.model;
  if (!t || disabled.value || (accepted && !path.value)) return;
  sending.value = true;
  try {
    await m.onAction("plan", { sessionId: t.session_id, turnId: t.id, accepted });
  } finally {
    sending.value = false;
  }
}
</script>

<template>
  <section
    v-if="visible"
    class="plan-card"
    :class="{ 'is-clipped': isOverflowing }"
    :data-state="planState"
    :aria-label="model.en ? 'Plan' : '计划'"
  >
    <div class="plan-card-head">
      <span class="plan-card-label">
        <Glyph :path="GLYPHS.fileText" :size="14" />
        <span>{{ model.en ? "Plan" : "计划" }}</span>
        <span v-if="statusMeta" class="plan-card-status" :data-tone="statusMeta.tone">
          <span class="plan-card-dot" aria-hidden="true" />
          {{ model.en ? statusMeta.labelEn : statusMeta.label }}
        </span>
      </span>
      <NTooltip>
        <template #trigger>
          <button
            type="button"
            class="btn btn-ghost btn-xs btn-icon-only plan-card-copy"
            :aria-label="copied ? (model.en ? 'Copied' : '已复制') : (model.en ? 'Copy plan' : '复制计划')"
            @click="copyPlan"
          >
            <Glyph :path="copied ? GLYPHS.check : GLYPHS.copy" :size="14" />
          </button>
        </template>
        {{ copied ? (model.en ? "Copied" : "已复制") : (model.en ? "Copy plan" : "复制计划") }}
      </NTooltip>
    </div>

    <div class="plan-card-body">
      <div ref="previewRef" class="plan-card-preview" :class="{ 'is-faded': isOverflowing }">
        <Markup :source="displayMarkdown" :model="model" />
      </div>
      <div v-if="path" class="plan-card-float">
        <NTooltip placement="top">
          <template #trigger>
            <NButton type="primary" round size="small" @click="openPlan">
              <span>{{ model.en ? "View full plan" : "查看完整计划" }}</span>
              <Glyph :path="GLYPHS.arrowRight" :size="14" />
            </NButton>
          </template>
          {{ path }}
        </NTooltip>
      </div>
    </div>

    <div v-if="isAwaiting" class="plan-card-decide">
      <span role="status" class="plan-card-decide-hint">
        {{ model.en ? "Review the plan document before executing." : "确认方案后将自动开始执行，也可直接发消息提出调整。" }}
      </span>
      <div class="plan-card-actions">
        <NButton v-if="path" size="small" quaternary @click="openPlan">
          {{ model.en ? "View document" : "查看文档" }}
        </NButton>
        <NButton size="small" quaternary :disabled="disabled" @click="decide(false)">
          {{ model.en ? "Cancel" : "取消" }}
        </NButton>
        <NButton size="small" type="primary" :loading="sending" :disabled="disabled || !path" @click="decide(true)">
          {{ model.en ? "Confirm & execute" : "确认执行" }}
        </NButton>
      </div>
    </div>
  </section>
</template>
