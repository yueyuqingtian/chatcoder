<script setup lang="ts">
/**
 * plan-pet-realtime-1：桌宠展开详情面板（对齐老版 DetailPanel.tsx 信息密度与 AGENTS.md 设计语言）。
 */
import { computed } from "vue";
import { NCollapseTransition } from "naive-ui";
import { liveToLine, toolDisplay, type LiveItem } from "../../native/petLive";
import { cardStopKey, cardStopTarget, type RecentDone, type StopNote, type TaskCard } from "../../native/petCards";
import LiveTicker from "./LiveTicker.vue";
import { PetIcon, type ActivityKind } from "./petIcons";

function formatElapsed(from: number | null, now: number): string {
  if (!from) return "";
  const sec = Math.max(0, Math.floor((now - from) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

function formatRelative(at: number, now: number): string {
  const min = Math.floor(Math.max(0, now - at) / 60000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  return hour < 24 ? `${hour} 小时前` : `${Math.floor(hour / 24)} 天前`;
}

const MAX_RENDER = 6;
const STATUS_LABEL: Record<TaskCard["status"], string> = {
  running: "执行中",
  waiting: "等待",
  failed: "失败",
};

const props = defineProps<{
  cards: TaskCard[];
  aggregate: { total: number; waiting: number; failed: number };
  recent: RecentDone[];
  primaryId: number | null;
  primaryLive: LiveItem[];
  selected: number | null;
  now: number;
  status: string;
  stopping?: number;
  stopNoteFor: (card: TaskCard) => StopNote | undefined;
}>();

const emit = defineEmits<{
  select: [sessionId: number | null];
  focus: [sessionId: number];
  stop: [card: TaskCard];
  hide: [];
  settings: [];
  close: [];
}>();

const shown = computed(() => props.cards.slice(0, MAX_RENDER));
const liveHint = computed(() => {
  if (props.status) return props.status;
  if (props.primaryLive.length > 0) {
    const line = liveToLine(props.primaryLive[0]);
    return line.target ? `${line.verb} · ${line.target}` : line.verb;
  }
  return "";
});

function progressOf(c: TaskCard) {
  const total = c.steps.length;
  const done = c.steps.filter((s) => s.status === "done").length;
  return { total, done, pct: total > 0 ? Math.round((done / total) * 100) : 0 };
}

function stepSummary(c: TaskCard): string {
  const p = progressOf(c);
  if (p.total > 0) return `第 ${Math.min(p.done + 1, p.total)}/${p.total} 步`;
  if (c.status === "waiting") return c.waitingReason || "等待你的决定";
  if (c.status === "failed") return c.errorText || "执行异常";
  if (c.sessionId === props.primaryId && props.primaryLive.length > 0) {
    const l = liveToLine(props.primaryLive[0]);
    return l.target ? `${l.verb} · ${l.target}` : l.verb;
  }
  return c.currentAction || c.goalText || "执行中";
}

function toolLabel(name: string): string {
  return toolDisplay(name).verb;
}

function canStop(c: TaskCard): boolean {
  return !props.stopping && !!cardStopTarget(c) && !props.stopNoteFor(c)?.accepted;
}

const GoSessionIcon = () => PetIcon.goSession(12);
const StopRunIcon = () => PetIcon.stopRun(10);
const HideIcon = () => PetIcon.hide(12);
const SettingsIcon = () => PetIcon.settings(12);
const ActivityGlyph = (p: { kind: ActivityKind }) => PetIcon.activity(p.kind, 12);
</script>

<template>
  <section class="pet-panel" aria-label="桌宠任务详情">
    <div class="pet-panel-head">
      <div class="pet-panel-title">
        {{ aggregate.total > 0 ? `${aggregate.total} 个任务` : "当前无运行任务" }}
      </div>
      <div v-if="liveHint" class="pet-panel-live">
        <ActivityGlyph :kind="status ? 'fail' : (primaryLive[0] ? liveToLine(primaryLive[0]).kind : 'thinking')" />
        <LiveTicker :text="liveHint" />
      </div>
      <div v-if="aggregate.waiting > 0 || aggregate.failed > 0 || cards.length > MAX_RENDER" class="pet-panel-sub">
        <span v-if="aggregate.waiting > 0" class="pet-chip is-waiting">{{ aggregate.waiting }} 个等待</span>
        <span v-if="aggregate.failed > 0" class="pet-chip is-failed">{{ aggregate.failed }} 个失败</span>
        <span v-if="cards.length > MAX_RENDER" class="pet-chip">显示前 {{ MAX_RENDER }} 个</span>
      </div>
    </div>

    <div class="pet-panel-list">
      <div
        v-for="c in shown"
        :key="c.sessionId"
        class="pet-card"
        :class="[`is-${c.status}`, { 'is-selected': selected === c.sessionId }]"
      >
        <button
          type="button"
          class="pet-card-head"
          :aria-expanded="selected === c.sessionId"
          @click="emit('select', selected === c.sessionId ? null : c.sessionId)"
        >
          <span class="pet-card-badge" :class="`is-${c.status}`">{{ stopNoteFor(c)?.text || STATUS_LABEL[c.status] }}</span>
          <span class="pet-card-title">{{ c.title }}</span>
          <span v-if="c.subagentCount > 0" class="pet-card-sub">+{{ c.subagentCount }} 子</span>
          <span class="pet-card-time">{{ formatElapsed(c.startedAt, now) }}</span>
        </button>

        <div class="pet-card-line">
          <span class="pet-card-step">{{ stepSummary(c) }}</span>
          <span v-if="progressOf(c).total > 0" class="pet-card-bar">
            <span class="pet-card-bar-fill" :style="{ width: progressOf(c).pct + '%' }" />
          </span>
        </div>

        <NCollapseTransition :show="selected === c.sessionId">
          <div class="pet-card-detail">
            <div v-if="c.steps.length > 0" class="pet-step-list">
              <div v-for="(s, idx) in c.steps" :key="`${idx}-${s.content}`" class="pet-step" :class="`is-${s.status}`">
                <span class="pet-step-icon" :class="`is-${s.status}`" aria-hidden="true" />
                <span class="pet-step-text">{{ s.content }}</span>
                <span v-if="s.activeForm && s.status === 'running'" class="pet-step-note">{{ s.activeForm }}</span>
              </div>
            </div>
            <div v-else class="pet-empty-line">暂无步骤清单</div>

            <div v-if="c.lastResult" class="pet-kv">
              <span class="pet-kv-key">最近工具</span>
              <span :class="c.lastResult.ok ? 'pet-kv-ok' : 'pet-kv-fail'">
                {{ toolLabel(c.lastResult.tool) }}{{ c.lastResult.ok ? " · 成功" : " · 失败" }}
              </span>
            </div>
            <div v-if="c.subagentCount > 0" class="pet-kv">
              <span class="pet-kv-key">子代理</span>
              <span>运行中 {{ c.subagentCount }} 个</span>
            </div>
            <div v-if="c.goalText" class="pet-kv">
              <span class="pet-kv-key">目标</span>
              <span>{{ c.goalText }}{{ c.goalTurnsUsed > 0 ? ` · 第 ${c.goalTurnsUsed} 轮` : "" }}</span>
            </div>

            <div class="pet-card-actions">
              <button type="button" class="pet-action-btn is-primary" @click="emit('focus', c.sessionId)">
                <GoSessionIcon /><span>回到会话</span>
              </button>
              <button
                v-if="c.hasRunning"
                :key="cardStopKey(c)"
                type="button"
                class="pet-action-btn is-danger"
                :data-pet-turn="cardStopTarget(c)"
                :disabled="!canStop(c)"
                @click="emit('stop', c)"
              >
                <StopRunIcon /><span>停止</span>
              </button>
            </div>
          </div>
        </NCollapseTransition>
      </div>

      <div v-if="!cards.length" class="pet-panel-empty">
        <div class="pet-empty-line">暂无运行中的任务</div>
        <div v-if="recent.length > 0" class="pet-recent">
          <button
            v-for="r in recent.slice(0, 3)"
            :key="r.sessionId"
            type="button"
            class="pet-recent-row"
            @click="emit('focus', r.sessionId)"
          >
            <span class="pet-recent-title">{{ r.title }}</span>
            <span class="pet-recent-time">{{ formatRelative(r.at, now) }}</span>
          </button>
        </div>
      </div>
    </div>

    <div class="pet-panel-foot">
      <span class="pet-foot-count">{{ aggregate.total }} 个任务</span>
      <button type="button" class="pet-foot-btn" @click="emit('settings')">
        <SettingsIcon /><span>设置</span>
      </button>
      <button type="button" class="pet-foot-btn" @click="emit('hide')">
        <HideIcon /><span>隐藏</span>
      </button>
      <button type="button" class="pet-foot-btn" @click="emit('close')">收起</button>
    </div>
  </section>
</template>

<style scoped>
.pet-panel-live {
  display: flex;
  align-items: center;
  gap: 5px;
  margin-top: 4px;
  font-size: 11px;
  line-height: 1.4;
  color: var(--color-foreground-subtle);
}
.pet-panel-live :deep(svg) { flex-shrink: 0; opacity: 0.85; }
.pet-card-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}
.pet-action-btn {
  flex: 1;
  min-width: 0;
  height: 28px;
  padding: 0 10px;
  border: 1px solid var(--color-border);
  border-radius: var(--r-md, 8px);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  background: transparent;
  color: var(--color-foreground);
  font: inherit;
  font-size: 12px;
  font-weight: 500;
  line-height: 1;
  cursor: pointer;
  transition: opacity var(--dur-fast, 120ms) var(--pet-ease), background var(--dur-fast, 120ms) var(--pet-ease);
}
.pet-action-btn.is-primary {
  border: 0;
  background: var(--accent);
  color: var(--accent-contrast);
}
.pet-action-btn.is-primary:hover { opacity: 0.88; }
.pet-action-btn.is-danger {
  flex: none;
  color: var(--color-destructive, #dc2626);
  border-color: color-mix(in oklab, var(--color-destructive, #ef4444) 40%, transparent);
}
.pet-action-btn.is-danger:hover:not(:disabled) {
  background: color-mix(in oklab, var(--color-destructive, #ef4444) 12%, transparent);
}
.pet-action-btn:disabled { opacity: 0.45; cursor: not-allowed; }
.pet-foot-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  line-height: 1;
}
.pet-panel-head, .pet-card-detail, .pet-kv { line-height: 1.45; }
.pet-step { display: flex; align-items: center; gap: 6px; line-height: 1.45; }
.pet-step-icon { margin-top: 0; flex-shrink: 0; }
.pet-card-badge { flex-shrink: 0; line-height: 1.3; }
</style>
