<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton, NTooltip, NPopover } from "naive-ui";
import type { WorkflowNodeBrief } from "../../../../client/src/api/client";
import type { Attempt } from "../../panels/WorkflowDetail";
import PrintGlyph from "../../design/PrintGlyph.vue";
import FoldSection from "./FoldSection.vue";
import {readOnlyReviewBadge,reviewObservation} from "../../core/workflowReview";

const props = defineProps<{
  node: WorkflowNodeBrief;
  visible?: boolean;
  history: () => Promise<Attempt[]>;
}>();

const observation = computed(() => reviewObservation(props.node));
const badge = computed(() => readOnlyReviewBadge(props.node));
const severityMap: Record<string, string> = {
  blocker: "阻断",
  major: "重要",
  minor: "次要",
};
const severityRank: Record<string, number> = {
  blocker: 0,
  major: 1,
  minor: 2,
};

const host = ref<HTMLElement>();
const open = ref(false);
const detail = ref<HTMLElement>();
const showHistory = ref(false);
const showAllIssues = ref(false);
const failed = ref(false);
const attempts = shallowRef<Attempt[]>();

const issues = computed(() =>
  [...(observation.value?.issues ?? props.node.detail?.issues ?? [])].sort(
    (a, b) => (severityRank[a.severity] ?? 3) - (severityRank[b.severity] ?? 3),
  ),
);
const topIssues = computed(() => issues.value.slice(0, 3));
const restIssues = computed(() => issues.value.slice(3));

const preview = computed(() =>
  (observation.value?.summary || props.node.summary || "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[#*`>~|]/g, "")
    .replace(/\s+/g, " ")
    .trim(),
);

const trail = computed(() =>
  [props.node.program_title, props.node.flow_title, props.node.node_title].filter(Boolean).join(" › "),
);
const hasHistory = computed(() => props.node.program_id != null && !!props.node.flow_key);
const hasDetail = computed(
  () =>
    !!observation.value || !!preview.value ||
    !!props.node.detail?.plan?.length ||
    !!props.node.detail?.verification?.length ||
    issues.value.length > 0 ||
    hasHistory.value,
);
const attemptCount = computed(() => Math.max(1, props.node.attempt_no));
const detailId = computed(() => `wf-detail-${props.node.node_id}`);

function onOutside(e: PointerEvent) {
  if (!host.value?.contains(e.target as Node) && !detail.value?.contains(e.target as Node)) open.value = false;
}

function onEscape(e: KeyboardEvent) {
  if (e.key !== "Escape") return;
  e.preventDefault();
  e.stopPropagation();
  open.value = false;
  host.value?.querySelector("button")?.focus();
}

watch(open, (visible, _, cleanup) => {
  if (!visible) return;
  window.addEventListener("pointerdown", onOutside, true);
  window.addEventListener("keydown", onEscape, true);
  cleanup(() => {
    window.removeEventListener("pointerdown", onOutside, true);
    window.removeEventListener("keydown", onEscape, true);
  });
});

watch(
  () => props.visible,
  (v) => {
    if (!v) open.value = false;
  },
);

let seq = 0;
watch(() => props.node.node_id, () => {
  ++seq;
  open.value = showHistory.value = showAllIssues.value = failed.value = false;
  attempts.value = undefined;
});
async function readAttempts() {
  const request = ++seq;
  failed.value = false;
  try {
    const list = await props.history();
    if (request === seq) attempts.value = list;
  } catch {
    if (request === seq) failed.value = true;
  }
}

watch(
  () => [props.node.attempt_no, props.node.status] as const,
  ([n, s], [before, status]) => {
    if (n === before && s === status) return;
    ++seq;
    attempts.value = undefined;
    if (open.value && showHistory.value) void readAttempts();
  },
);

watch(
  () => open.value && showHistory.value,
  (on) => {
    if (on && !attempts.value) void readAttempts();
  },
);

onBeforeUnmount(() => {
  ++seq;
});
</script>

<template>
  <div ref="host" class="subagent-wf-head" aria-label="工作流节点">
    <NTooltip
      placement="bottom"
      :delay="400"
      :style="{ maxWidth: 'min(360px,85vw)', overflowWrap: 'anywhere' }"
    >
      <template #trigger>
        <span class="subagent-wf-trail">{{ trail }}</span>
      </template>
      {{ trail }}
    </NTooltip>

    <div class="subagent-wf-bar">
      <span class="subagent-wf-chips">
        <span class="subagent-wf-chip">第 {{ attemptCount }} 次尝试</span>
        <span
          v-if="badge"
          class="subagent-wf-chip"
          :data-verdict="badge.decision"
        >
          {{ badge.label }}
        </span>
      </span>
      <NPopover v-if="hasDetail" trigger="manual" :show="open" raw :show-arrow="false" placement="bottom-end" :flip="true">
        <template #trigger>
          <NButton size="tiny" quaternary aria-label="工作流详情" :aria-expanded="open"
            :aria-controls="detailId" @click="open = !open">
            <span>{{ issues.length ? `${issues.length} 条问题` : "详情" }}</span>
            <PrintGlyph name="" :size="12" fallback="m5 9 7 7 7-7" />
          </NButton>
        </template>
        <div
          ref="detail"
          :id="detailId"
          class="subagent-wf-detail"
          data-state="open"
        >
          <p v-if="observation" class="subagent-wf-meta">此评估只记录结论与问题，不等待审批，也不会触发返工。</p>
          <p v-else-if="badge" class="subagent-wf-meta">此评估摘要仅作历史只读记录，不构成审批或返工凭证。</p>
          <p v-if="preview" class="subagent-wf-brief">{{ preview }}</p>
          <p v-if="node.mode || node.rework_round > 0" class="subagent-wf-meta">
            <span v-if="node.mode">模式 {{ node.mode }}</span>
            <span v-if="node.rework_round > 0">返工 {{ node.rework_round }} 次</span>
          </p>

          <div v-if="node.detail?.plan?.length" class="subagent-wf-section">
            <span class="subagent-wf-section-title">计划</span>
            <ol class="subagent-wf-list">
              <li v-for="(item, idx) in node.detail.plan" :key="idx">{{ item }}</li>
            </ol>
          </div>

          <div v-if="node.detail?.verification?.length" class="subagent-wf-section">
            <span class="subagent-wf-section-title">验证</span>
            <ul class="subagent-wf-list">
              <li v-for="(item, idx) in node.detail.verification" :key="idx">{{ item }}</li>
            </ul>
          </div>

          <div v-if="issues.length > 0" class="subagent-wf-section">
            <span class="subagent-wf-section-title">评估问题</span>
            <ul class="wf-issues" aria-label="评估问题">
              <li v-for="(item, idx) in topIssues" :key="idx" class="wf-issue">
                <span class="wf-issue-sev" :data-sev="item.severity">
                  {{ severityMap[item.severity] || "问题" }}
                </span>
                <span class="wf-issue-body">
                  <span class="wf-issue-text">{{ item.problem }}</span>
                  <span v-if="item.file" class="wf-issue-loc">
                    {{ item.file }}{{ item.line ? `:${item.line}` : "" }}
                  </span>
                  <span v-if="item.fix_hint" class="wf-issue-fix">建议：{{ item.fix_hint }}</span>
                </span>
              </li>
            </ul>
            <template v-if="issues.length > 3">
              <FoldSection :show="showAllIssues">
                <ul class="wf-issues" aria-label="评估问题">
                  <li v-for="(item, idx) in restIssues" :key="idx" class="wf-issue">
                    <span class="wf-issue-sev" :data-sev="item.severity">
                      {{ severityMap[item.severity] || "问题" }}
                    </span>
                    <span class="wf-issue-body">
                      <span class="wf-issue-text">{{ item.problem }}</span>
                      <span v-if="item.file" class="wf-issue-loc">
                        {{ item.file }}{{ item.line ? `:${item.line}` : "" }}
                      </span>
                      <span v-if="item.fix_hint" class="wf-issue-fix">建议：{{ item.fix_hint }}</span>
                    </span>
                  </li>
                </ul>
              </FoldSection>
              <NButton
                size="tiny"
                quaternary
                :aria-expanded="showAllIssues"
                @click="showAllIssues = !showAllIssues"
              >
                {{ showAllIssues ? "收起" : `展开全部 ${issues.length} 条` }}
              </NButton>
            </template>
          </div>

          <div v-if="hasHistory" class="subagent-wf-section">
            <NButton
              quaternary
              size="tiny"
              :aria-expanded="showHistory"
              @click="showHistory = !showHistory"
            >
              {{ showHistory ? "收起尝试记录" : `尝试记录 · ${attemptCount} 次` }}
            </NButton>
            <FoldSection :show="showHistory">
              <div v-if="failed" role="alert">
                尝试记录加载失败
                <NButton quaternary size="tiny" @click="readAttempts">重试</NButton>
              </div>
              <div v-else-if="!attempts?.length" class="wf-attempts-state">
                {{ attempts ? "暂无记录" : "正在读取…" }}
              </div>
              <ol v-else class="wf-attempts" aria-label="尝试记录">
                <li
                  v-for="a in attempts"
                  :key="a.no"
                  class="wf-attempt"
                  :data-status="a.state"
                >
                  <span class="wf-attempt-head">{{ a.heading }}</span>
                  <span class="wf-attempt-time">{{ a.time }}</span>
                  <span v-if="a.reason" class="wf-attempt-reason">{{ a.reason }}</span>
                </li>
              </ol>
            </FoldSection>
          </div>
        </div>
      </NPopover>
    </div>
  </div>
</template>
<style scoped>
/* plan-core4-1228：让浮层脱离头部滚动区，由弹层管理器在可用空间内翻转。 */
.subagent-wf-detail {
  position:static; width:min(356px,calc(100vw - 32px)); margin:0;
  max-height:min(48vh,420px); overflow:auto; overscroll-behavior:contain;
  box-sizing:border-box; line-height:1.55; color:var(--text-1); background:var(--bg-panel);
  overflow-wrap:anywhere; border-radius:var(--r-pop);
}
</style>
