<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
/** S15 定时自动化设置与直达页：任务筛选分页、倒计时、排程预览、二次确认试跑/删除及模板库入口。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { NButton, NCollapseTransition, NInput, NModal, NPagination, NSwitch, NTooltip } from "naive-ui";
import type { ScheduledRunStatus, ScheduledTaskOut as Task } from "@chatcoder/shared";
import {
  absTime,
  describeCron,
  scheduleDirectory,
  schedulePreview,
  schedulePreviewGate,
  missedEstimateText,
  relTime,
  templates,
  type ScheduleHost,
  type SchedulePreview,
  type Seed,
  type SessionChoice,
} from "../../core/schedule";
import { focusIn } from "../../design-support/scopeRail";
import PrintGlyph from "../../design/PrintGlyph.vue";
import DadaEmpty from "../../design/DadaEmpty.vue";
import ScheduleForm from "./ScheduleForm.vue";
import "../../plugins/schedule.css";
import "../../design-support/schedule-book.css";

defineOptions({ name: "Schedule" });

const props = withDefaults(defineProps<{
  host: ScheduleHost;
  sessions: SessionChoice[];
  currentId?: number | null;
  projectId?: number | null;
  gallery?: boolean;
  keepAwake?: boolean;
  setAwake: (value: boolean) => void;
}>(), {
  currentId: null,
  gallery: false,
  keepAwake: false,
});

const statusLabel: Record<ScheduledRunStatus, string> = {
  triggered: "已触发",
  ok: "成功",
  failed: "失败",
  skipped: "已跳过",
  cancelled: "已取消",
  orphaned: "会话失效",
};

type FilterKind = "all" | "enabled" | "disabled" | "attention";
type Dialog = { task: Task; run: boolean };

const tasks = shallowRef<Task[]>();
const manualOnly = ref(false);
// plan-r0108-1：后端返回 automatic_dispatch="available" 时真实展示后台调度运行态，不再恒定提示"未确认"。
const autoDispatch = ref(false);
const error = ref("");
const loading = ref(false);
const pending = ref<number>();
const now = ref(Date.now());
type PreviewCard = {id:number;state:"loading"|"failed"} | {id:number;state:"ready";data:SchedulePreview};
const preview = shallowRef<PreviewCard>();
const previewGate = schedulePreviewGate();
const modal = shallowRef<{ editing: Task | null; seed: Seed }>();
const confirmation = shallowRef<Dialog>();
const root = ref<HTMLElement>();
const book = ref<HTMLElement>();
const query = ref("");
const page = ref(1);
const mode = ref<FilterKind>("all");
const pageSize = 24;

const reconciliationScenarioLabel: Record<"none" | "normal_slot" | "skip_slot" | "one_catch_up", string> = {
  none: "当前非到期或未启用状态",
  normal_slot: "命中当前正常宽限窗口",
  skip_slot: "已错过（按跳过策略不再补跑）",
  one_catch_up: "已错过（按补跑一次归类，仍不自动执行）",
};
const activeSessionIds = computed(() => new Set(props.sessions.map((s) => s.id)));
const previewError = ref("");
function errorDetail(e: unknown, fallback: string) {
  const msg = e instanceof Error && e.message.trim() ? e.message.trim().slice(0, 160) : "";
  return msg && msg !== "操作未完成" ? `${fallback}（${msg}）` : fallback;
}

const needsAttention = (t: Task) => t.last_status === "failed" || t.last_status === "orphaned";
const matches = computed(() => {
  const term = query.value.trim().toLocaleLowerCase();
  const all = tasks.value ?? [];
  return term ? all.filter((t) => t.name.toLocaleLowerCase().includes(term) || (`#${t.session_id}`).includes(term)) : all;
});
const shown = computed(() => matches.value.filter((t) => mode.value === "all" || (
  mode.value === "attention" ? needsAttention(t) : mode.value === "enabled" ? t.enabled : !t.enabled
)));
const visiblePage = computed(() => Math.min(page.value, Math.max(1, Math.ceil(shown.value.length / pageSize))));
const slice = computed(() => shown.value.slice((visiblePage.value - 1) * pageSize, visiblePage.value * pageSize));
const locked = computed(() => pending.value !== undefined || loading.value);
const showToolbar = computed(() => Boolean(tasks.value?.length) && (tasks.value!.length >= 2 || Boolean(query.value) || mode.value !== "all"));

const filterGroups = computed(() => {
  const source = matches.value;
  const total = source.length;
  const on = source.filter((t) => t.enabled).length;
  const issues = source.filter(needsAttention).length;
  return [
    ["all", "全部", total],
    ["enabled", manualOnly.value ? "配置已启用" : "已启用", on],
    ["disabled", "已停用", total - on],
    ["attention", "需关注", issues],
  ] as const;
});

function clearPreview(){
  previewGate.cancel();
  preview.value=undefined;
}
watch([()=>props.host,()=>props.projectId,()=>props.currentId,()=>props.gallery,visiblePage,tasks],clearPreview,{flush:"sync"});

function setFilter(kind: FilterKind, term = query.value) {
  if (kind === mode.value && query.value === term) return;
  mode.value = kind;
  query.value = term;
  page.value = 1;
  clearPreview();
}

function clearFilter() {
  setFilter("all", "");
  // 自动刷新期间任务数可能降至一条，届时工具行会收起。
  focusIn(root, (tasks.value?.length ?? 0) > 1 ? ".wa-directory .n-input input" : ".wa-start button:not(:disabled)");
}

function goPage(value: number) {
  page.value = value;
  clearPreview();
  void nextTick(() => {
    const task = book.value?.querySelector<HTMLElement>(".wa-task");
    task?.focus({ preventScroll: true });
    task?.scrollIntoView({ block: "nearest" });
  });
}

let active = true;
let generation = 0;
let timer: ReturnType<typeof setInterval> | undefined;

async function refresh() {
  if (!active) return;
  const ticket = ++generation;
  clearPreview();
  loading.value = true;
    error.value = "";
    previewError.value = "";
    try {
      const raw = await props.host.list();
      const directory = scheduleDirectory(raw);
      if (!active || generation !== ticket) return;
      tasks.value = directory.items;
      manualOnly.value = directory.manualOnly;
      autoDispatch.value = Boolean(raw && typeof raw === "object" && !Array.isArray(raw)
        && (raw as Record<string, unknown>).automatic_dispatch === "available");
    } catch (e) {
      if (active && ticket === generation) {
        manualOnly.value = false;
        autoDispatch.value = false;
        error.value = errorDetail(e, "加载失败，请刷新任务列表。");
      }
    } finally {
    if (active && generation === ticket) loading.value = false;
  }
}

onMounted(() => {
  void refresh();
  timer = setInterval(() => {
    if (!document.hidden && tasks.value?.length) now.value = Date.now();
  }, 1000);
});

onBeforeUnmount(() => {
  active = false;
  ++generation;
  clearPreview();
  clearInterval(timer);
});

async function showPreview(task:Task){
  if(!active||locked.value||!slice.value.includes(task))return;
  if(preview.value?.id===task.id&&preview.value.state!=="failed"){
    clearPreview();
    return;
  }
  const expectedTaskId=task.id,expectedSessionId=task.session_id,expectedCron=task.cron;
  if(!Number.isSafeInteger(expectedTaskId)||expectedTaskId<=0||
      !Number.isSafeInteger(expectedSessionId)||expectedSessionId<=0){
    previewError.value="无法核对排程预览：任务或会话标识无效。";
    preview.value={id:task.id,state:"failed"};
    return;
  }
  const request=previewGate.begin();
  preview.value={id:task.id,state:"loading"};
  previewError.value="";
  const current=()=>active&&request.valid()&&slice.value.includes(task)&&
    task.id===expectedTaskId&&task.session_id===expectedSessionId&&task.cron===expectedCron;
  try{
    const wire=await props.host.preview(expectedTaskId,5,request.signal);
    if(current())preview.value={id:expectedTaskId,state:"ready",data:schedulePreview(wire,expectedCron,{taskId:expectedTaskId,sessionId:expectedSessionId})};
  }catch(e){
    if(current()){
      previewError.value=errorDetail(e,"无法核对排程预览。再次点击「排程」可重试。");
      preview.value={id:expectedTaskId,state:"failed"};
    }
  }
}
async function change(task: Task, action: "run" | "delete" | "toggle", enabled?: boolean) {
  if (pending.value !== undefined || loading.value) return;
  clearPreview();
  pending.value = task.id;
  error.value = "";
  confirmation.value = undefined;
  try {
    if (action === "toggle") await props.host.update(task.id, { enabled: Boolean(enabled) });
    else if (!(await (action === "run" ? props.host.run(task.id) : props.host.remove(task.id))).ok) {
      throw new Error("操作未完成");
    }
    if (active) await refresh();
  } catch (e) {
    if (active) error.value = errorDetail(e, "无法确认操作结果，请刷新任务列表后再试。");
  } finally {
    if (active) pending.value = undefined;
  }
}

function createTask(seed: Seed = null) {
  modal.value = { editing: null, seed };
}

function onFormSaved() {
  modal.value = undefined;
  void refresh();
}
</script>

<template>
  <div ref="root" class="wb-schedule" data-native-settings="scheduled">
    <section>
      <Teleport defer to="#native-page-actions">
        <div class="wa-start">
          <NButton size="small" quaternary :disabled="locked" aria-label="刷新" @click="void refresh()"><SettingIcon name="reload"/>{{ loading ? "刷新中…" : "刷新" }}</NButton>
          <NButton size="small" type="primary" :disabled="locked" aria-label="新建自动化" @click="createTask()"><SettingIcon name="plus"/>新建自动化</NButton>
        </div>
      </Teleport>

      <p class="sched-note" v-if="manualOnly" data-schedule-dispatch="manual-only">
        当前后端未授予自动调度权限（仅手动）。启用开关只保存配置，试跑需手动确认，预览或常亮唤醒均不会到点自动运行。
      </p>
      <p class="sched-note" v-else-if="autoDispatch" data-schedule-dispatch="available">
        后台定时调度器运行中（按 30 秒周期扫描到期任务并自动派发）；可随时手动试跑或启停任务。
      </p>
      <p class="sched-note" v-else data-schedule-dispatch="unverified">自动调度状态未确认。排程时间仅按表达式估算；未返回明确调度权限前不代表会自动运行。</p>

      <p v-if="error" role="alert" class="wa-error">{{ error }}</p>

      <DadaEmpty v-if="tasks && !tasks.length && !error" heading="暂无自动化任务" body="定时让嗒嗒执行一个任务，比如每天早上汇总昨天的提交">
        <NButton size="small" :disabled="locked" @click="createTask()"><SettingIcon name="plus"/>新建自动化</NButton>
      </DadaEmpty>

      <div v-if="showToolbar" class="wa-directory">
        <div role="group" aria-label="筛选状态" class="wa-status-select">
          <NButton
            v-for="[id, name, n] in filterGroups"
            :key="id"
            size="small"
            quaternary
            class="wa-status-button"
            :data-filter="id"
            :aria-pressed="mode === id"
            @click="setFilter(id)"
          >
            {{ name }}<small>{{ n }}</small>
          </NButton>
        </div>
        <NInput
          :value="query"
          size="small"
          clearable
          placeholder="查找任务或会话编号"
          :input-props="{ 'aria-label': '筛选自动化任务' }"
          @update:value="(v: string) => setFilter(mode, v)"
        />
        <div v-if="!shown.length" class="wa-no-match">
          <span role="status">没有符合条件的任务。</span>
          <NButton size="small" @click="clearFilter">清除筛选</NButton>
        </div>
      </div>

      <div ref="book" class="wa-book">
        <article
          v-for="task in slice"
          :key="task.id"
          class="wa-task"
          tabindex="-1"
          :data-task="task.id"
          :data-on="task.enabled"
          :data-attention="needsAttention(task)"
        >
          <div>
            <strong>{{ task.name }}</strong>
            <span v-if="task.last_status" :class="['wa-status', `wa-${task.last_status}`]">
              {{ statusLabel[task.last_status] }}
            </span>
            <p>
              <NTooltip :delay="250">
                <template #trigger><span>{{ describeCron(task.cron) }}</span></template>
                {{ task.cron }}
              </NTooltip>
              · 会话 #{{ task.session_id }}
              <template v-if="!activeSessionIds.has(task.session_id) && task.last_status !== 'orphaned'"> · 目标会话不在当前活动列表</template>
              {{ task.missed_policy === "run_once" ? (manualOnly ? " · 已保存补跑策略（未接入自动补跑）" : " · 错过补跑策略") : "" }}
            </p>
            <p class="wa-times">
              <NTooltip :delay="250">
                <template #trigger>
                  <span v-if="manualOnly">计划记录：{{ task.enabled ? absTime(task.next_run_at) : "配置已停用" }}</span>
                  <span v-else>计划时间：{{ task.enabled ? relTime(task.next_run_at, now) : "已停用" }}</span>
                </template>
                {{ absTime(task.next_run_at) }}
              </NTooltip>
              <NTooltip :delay="250">
                <template #trigger>
                  <span>上次：{{ relTime(task.last_run_at, now) }}</span>
                </template>
                {{ absTime(task.last_run_at) }}
              </NTooltip>
            </p>
            <p v-if="task.last_error" class="wa-error">{{ task.last_error }}</p>
          </div>

          <div class="wa-commands">
            <NSwitch
              :value="task.enabled"
              :disabled="locked"
              :aria-label="`${manualOnly ? '启用配置' : '启用'} ${task.name}`"
              @update:value="(value: boolean) => void change(task, 'toggle', value)"
            />
            <NButton size="small" quaternary :disabled="locked" :aria-label="`排程 ${task.name}`" :aria-expanded="preview?.id===task.id" @click="void showPreview(task)">
              排程
            </NButton>
            <NButton size="small" quaternary :disabled="locked" :aria-label="`立即试跑 ${task.name}`" @click="confirmation = { task, run: true }"><SettingIcon name="caretRight"/>试跑</NButton>
            <NButton size="small" quaternary :disabled="locked" :aria-label="`编辑 ${task.name}`" @click="modal = { editing: task, seed: null }"><SettingIcon name="edit"/>编辑</NButton>
            <NButton size="small" quaternary :disabled="locked" :aria-label="`删除 ${task.name}`" @click="confirmation = { task, run: false }"><SettingIcon name="delete"/>删除</NButton>
          </div>

          <NCollapseTransition :show="preview?.id === task.id" class="wa-preview">
            <template v-if="preview?.id === task.id">
              <p v-if="preview.state==='loading'" role="status">正在读取排程预览…</p>
              <p v-else-if="preview.state==='failed'" role="alert">{{ previewError || '无法核对排程预览。再次点击「排程」可重试。' }}</p>
              <template v-else-if="preview.state==='ready'">
                <p>仅供只读估算。查看预览不会授予调度权限，也不会领取、执行或补发任务。</p>
                <p v-if="preview.data.missed" :data-missed-schedule="preview.data.missed.status">
                  {{ missedEstimateText[preview.data.missed.status] }}（按旧版默认宽限 {{ preview.data.missed.graceSeconds / 60 }} 分钟估算）
                </p>
                <p v-else data-missed-schedule="unavailable">未提供错过排程估算，只显示预计时间。</p>
                <p v-if="preview.data.reconciliation&&preview.data.reconciliation.taskId===task.id&&preview.data.reconciliation.sessionId===task.session_id" data-schedule-reconciliation="observe-only">
                  <template v-if="preview.data.reconciliation.dueUtc">
                    已核对 UTC 槽位：<time :datetime="preview.data.reconciliation.dueUtc">{{ preview.data.reconciliation.dueUtc }}</time>
                    （本地时间 {{ absTime(preview.data.reconciliation.dueUtc) }}，{{ reconciliationScenarioLabel[preview.data.reconciliation.scenario] }}）。
                  </template>
                  <template v-else>
                    无待核对的到期 UTC 槽位（{{ reconciliationScenarioLabel[preview.data.reconciliation.scenario] }}）。
                  </template>
                  自动执行授权：未授予 · 领取凭证：不可用（仅只读观察）。
                </p>
                <p v-else data-schedule-reconciliation="unverified">
                  未确认自动调度槽位与领取凭证（不确定），不会自动执行或补跑。
                </p>
                <ol v-if="preview.data.runs.length">
                  <li v-for="(date, i) in preview.data.runs" :key="i">
                    <NTooltip :delay="250">
                      <template #trigger><span>{{ absTime(date) }}</span></template>
                      {{ date }}
                    </NTooltip>
                  </li>
                </ol>
                <p v-else>没有可预览的排程时间。</p>
              </template>
            </template>
          </NCollapseTransition>
        </article>
      </div>

      <NPagination
        v-if="shown.length > pageSize"
        size="small"
        :page-size="pageSize"
        :item-count="shown.length"
        :page="visiblePage"
        :page-slot="5"
        @update:page="goPage"
      />

      <div v-if="gallery" class="wa-awake">
        <span>运行会话时保持电脑唤醒（仅防息屏，不启用后台定时）</span>
        <NSwitch :value="keepAwake" aria-label="保持电脑唤醒" @update:value="setAwake" />
      </div>
    </section>

    <template v-if="gallery">
      <section v-for="group in templates" :key="group.title">
        <h3>{{ group.title }}</h3>
        <div class="automation-grid wa-grid">
          <button
            v-for="item in group.items"
            :key="item.name"
            type="button"
            class="wa-card"
            @click="createTask(item)"
          >
            <strong><PrintGlyph name="arrow" :size="16" />{{ item.name }}</strong>
            <p>{{ item.desc }}</p>
            <span><PrintGlyph name="scheduled" :size="15" />{{ describeCron(item.cron) }}</span>
          </button>
        </div>
      </section>
    </template>

    <NModal
      v-if="confirmation"
      :show="true"
      preset="dialog"
      :type="confirmation.run ? 'warning' : 'error'"
      :title="confirmation.run ? '立即试跑？' : '删除自动化？'"
      :content="confirmation.run
        ? `确认后将向会话 #${confirmation.task.session_id} 提交「${confirmation.task.name}」的手动试跑请求；不改变排程。${!activeSessionIds.has(confirmation.task.session_id) || confirmation.task.last_status === 'orphaned' ? ' 注意：目标会话可能已不在活动列表，请求可能被拒绝。' : ''}`
        : `删除「${confirmation.task.name}」的任务配置？`"
      :positive-text="confirmation.run ? '确认试跑' : '确认删除'"
      negative-text="取消"
      @positive-click="() => void change(confirmation!.task, confirmation!.run ? 'run' : 'delete')"
      @negative-click="confirmation = undefined"
      @update:show="(visible: boolean) => { if (!visible) confirmation = undefined; }"
    />

    <ScheduleForm
      v-if="modal"
      :host="host"
      :manual-only="manualOnly"
      :sessions="sessions"
      :current-id="currentId"
      :project-id="projectId"
      :editing="modal.editing"
      :seed="modal.seed"
      @saved="onFormSaved"
      @close="modal = undefined"
    />
  </div>
</template>
