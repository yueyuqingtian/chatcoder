<script setup lang="ts">
/** S15 定时自动化任务表单弹窗：七类频率切换、350ms 防抖后端 Cron 校验与防过期响应覆盖。 */
import { computed, onBeforeUnmount, onMounted, reactive, ref, shallowRef, watch } from "vue";
import { NButton, NInput, NModal, NSelect } from "naive-ui";
import type { CronValidateOut, ScheduledMissedPolicy, ScheduledTaskOut } from "@chatcoder/shared";
import {
  FREQ_OPTS,
  INTERVAL_OPTS,
  MISSED_OPTS,
  WEEKDAY_LABELS,
  WEEKDAY_ORDER,
  absTime,
  buildCron,
  editSchedule,
  relTime,
  taskInput,
  type FreqMode,
  type ScheduleHost,
  type Seed,
  type SessionChoice,
} from "../../core/schedule";

defineOptions({ name: "ScheduleForm" });

const props = withDefaults(defineProps<{
  host: ScheduleHost;
  manualOnly?: boolean;
  editing?: ScheduledTaskOut | null;
  seed?: Seed;
  sessions: SessionChoice[];
  currentId?: number | null;
  projectId?: number | null;
}>(), {
  editing: null,
  seed: null,
  currentId: null,
  projectId: null,
});

const emit = defineEmits<{
  saved: [];
  close: [];
}>();

const minutes = Array.from({ length: 60 }, (_, value) => ({ value, label: `${String(value).padStart(2, "0")} 分` }));
const hours = Array.from({ length: 24 }, (_, value) => ({ value, label: `${String(value).padStart(2, "0")} 时` }));
const days = Array.from({ length: 31 }, (_, i) => ({ value: i + 1, label: `${i + 1} 日` }));

// 每次打开实例化一次；会话进度变化或后台轮询不得覆盖正在输入的内容。
const initialSessionId = props.editing
  ? props.editing.session_id
  : (props.currentId != null && props.sessions.some((s) => s.id === props.currentId)
    ? props.currentId
    : (props.sessions.find((s) => props.projectId != null && s.project_id === props.projectId)?.id ?? props.sessions[0]?.id ?? null));
const form = reactive(editSchedule(props.editing, props.seed, initialSessionId));
const check = shallowRef<CronValidateOut>();
const cron = computed(() => buildCron(form).trim());
const approved = ref("");
const checking = ref(false);
const saving = ref(false);
const failure = ref(false);
const failureText = ref("");
const now = ref(Date.now());
const data = computed(() => taskInput(form, approved.value, check.value));

const sessionAvailable = computed(() => form.session_id != null && props.sessions.some((s) => s.id === form.session_id));
/** plan-20261218-s15：编辑既有任务时原会话不在活动列表仅警告，保留原 session_id 不变的元数据仍可保存；新建仍须活动会话。 */
const canSubmitSession = computed(() => (props.editing ? form.session_id === props.editing.session_id : sessionAvailable.value));
const sessionOptions = computed(() => {
  const list: Array<{ label: string; value: number; disabled?: boolean }> = props.sessions.map((s) => ({
    label: `${s.title || `会话 #${s.id}`}${props.projectId != null && s.project_id != null && s.project_id !== props.projectId ? "（其他项目）" : ""}`,
    value: s.id,
  }));
  if (props.editing && !props.sessions.some((s) => s.id === props.editing!.session_id)) {
    list.unshift({ label: `原会话 #${props.editing.session_id}（已归档或不存在）`, value: props.editing.session_id, disabled: true });
  }
  return list;
});
const intervalOptions = computed(() => [...new Set([...INTERVAL_OPTS, form.intervalMinutes])]
  .sort((a, b) => a - b)
  .map((value) => ({ value, label: `${value} 分钟` })));
const missedDesc = computed(() => MISSED_OPTS.find((row) => row.value === form.missed_policy)?.desc ?? "");

let active = true;
let revision = 0;
let tick: ReturnType<typeof setInterval> | undefined;

onMounted(() => {
  tick = setInterval(() => {
    now.value = Date.now();
  }, 1000);
});

onBeforeUnmount(() => {
  active = false;
  ++revision;
  clearInterval(tick);
});

watch(cron, (value, _, cleanup) => {
  const id = ++revision;
  approved.value = "";
  check.value = undefined;
  checking.value = Boolean(value);
  if (!value) return;
  const timer = setTimeout(async () => {
    try {
      const result = await props.host.validate(value);
      if (!active || id !== revision) return;
      check.value = result;
      approved.value = value;
    } catch {
      if (active && id === revision) check.value = { valid: false, error: "校验服务暂不可用" };
    } finally {
      if (active && id === revision) checking.value = false;
    }
  }, 350);
  cleanup(() => clearTimeout(timer));
}, { immediate: true, flush: "sync" });

const hint = computed(() => {
  if (!cron.value) return form.freq === "weekly" ? "请至少选择一天。" : "请填写触发时间。";
  if (checking.value) return "校验中…";
  if (!check.value?.valid) return check.value?.error ?? "表达式无效。";
  const next = check.value.next_run_at;
  return !next || check.value.never_fires
    ? "未找到匹配此表达式的时间。"
    : props.manualOnly ? `预计匹配：${absTime(next)}（不自动运行）`
    : `下次触发时间估算：${absTime(next)}（${relTime(next, now.value)}，仅按表达式估算）`;
});

const hintError = computed(() => !checking.value && (!check.value?.valid || !check.value.next_run_at));

function toggleWeekday(day: number) {
  form.weekdays = form.weekdays.includes(day)
    ? form.weekdays.filter((d) => d !== day)
    : [...form.weekdays, day];
}

async function submit() {
  if (saving.value || checking.value || !data.value || form.session_id == null || !canSubmitSession.value) return;
  failure.value = false;
  failureText.value = "";
  saving.value = true;
  try {
    if (props.editing) await props.host.update(props.editing.id, data.value);
    else await props.host.create({ ...data.value, session_id: form.session_id });
    if (active) emit("saved");
  } catch (e) {
    if (active) {
      failure.value = true;
      failureText.value = e instanceof Error && e.message.trim() ? `保存失败：${e.message.trim().slice(0, 160)}` : "";
    }
  } finally {
    if (active) saving.value = false;
  }
}

function close() {
  if (!saving.value) emit("close");
}
</script>

<template>
  <NModal
    :show="true"
    preset="card"
    class="wa-form"
    :title="editing ? '编辑自动化' : '新建自动化'"
    :style="{ width: 'min(560px, calc(100vw - 40px))' }"
    :mask-closable="!saving"
    :closable="!saving"
    :close-on-esc="!saving"
    @update:show="(value: boolean) => { if (!value) close(); }"
  >
    <div class="wa-fields">
      <label>
        任务名称
        <NInput
          :value="form.name"
          type="text"
          :input-props="{ 'aria-label': '任务名称' }"
          :disabled="saving"
          placeholder="每日构建检查"
          @update:value="(v: string) => { form.name = v; }"
        />
      </label>

      <div class="wa-select">
        <span>注入到会话</span>
        <NSelect
          :value="form.session_id"
          :options="sessionOptions"
          :disabled="Boolean(editing) || saving"
          aria-label="注入到会话"
          :filterable="sessionOptions.length > 10"
          placeholder="请选择"
          @update:value="(v: number) => { form.session_id = v; }"
        />
      </div>
      <p v-if="editing && !sessionAvailable" role="status" class="wa-error">原目标会话已不在活动列表，仅可修改任务名称、表达式或说明等配置（不会绑定新会话，也不开放自动调度；手动试跑需先恢复该会话）。</p>
      <p v-else-if="editing">已创建的任务不能改绑会话。</p>
      <p v-else-if="!sessions.length" role="status" class="wa-error">当前没有可用的活动会话，请先在项目下新建会话。</p>

      <div class="wa-select">
        <span>触发频率</span>
        <NSelect
          :value="form.freq"
          :options="FREQ_OPTS"
          :disabled="saving"
          aria-label="触发频率"
          placeholder="请选择"
          @update:value="(v: FreqMode) => { form.freq = v; }"
        />
      </div>

      <label v-if="form.freq === 'custom'">
        自定义 cron 表达式
        <NInput
          :value="form.customCron"
          type="text"
          :input-props="{ 'aria-label': '自定义 cron 表达式' }"
          :disabled="saving"
          placeholder="0 9 * * 1-5"
          @update:value="(v: string) => { form.customCron = v; }"
        />
      </label>

      <div v-else-if="form.freq === 'interval'" class="wa-select">
        <span>触发间隔</span>
        <NSelect
          :value="form.intervalMinutes"
          :options="intervalOptions"
          :disabled="saving"
          aria-label="触发间隔"
          :filterable="intervalOptions.length > 10"
          placeholder="请选择"
          @update:value="(v: number) => { form.intervalMinutes = v; }"
        />
      </div>

      <div v-else-if="form.freq !== 'minute'">
        <div class="wa-line">
          <div v-if="form.freq === 'monthly'" class="wa-select">
            <span>每月触发日</span>
            <NSelect
              :value="form.monthDay"
              :options="days"
              :disabled="saving"
              aria-label="每月触发日"
              filterable
              placeholder="请选择"
              @update:value="(v: number) => { form.monthDay = v; }"
            />
          </div>
          <div v-if="form.freq !== 'hourly'" class="wa-select">
            <span>触发小时</span>
            <NSelect
              :value="form.hour"
              :options="hours"
              :disabled="saving"
              aria-label="触发小时"
              filterable
              placeholder="请选择"
              @update:value="(v: number) => { form.hour = v; }"
            />
          </div>
          <div class="wa-select">
            <span>触发分钟</span>
            <NSelect
              :value="form.minute"
              :options="minutes"
              :disabled="saving"
              aria-label="触发分钟"
              filterable
              placeholder="请选择"
              @update:value="(v: number) => { form.minute = v; }"
            />
          </div>
        </div>
        <p v-if="form.freq === 'monthly' && form.monthDay > 28">没有这一天的月份会自动跳过。</p>
        <div v-if="form.freq === 'weekly'" class="wa-week" role="group" aria-label="每周触发日">
          <NButton
            v-for="day in WEEKDAY_ORDER"
            :key="day"
            size="small"
            :type="form.weekdays.includes(day) ? 'primary' : 'default'"
            :disabled="saving"
            :aria-pressed="form.weekdays.includes(day)"
            :aria-label="WEEKDAY_LABELS[day]"
            @click="toggleWeekday(day)"
          >
            {{ WEEKDAY_LABELS[day] }}
          </NButton>
        </div>
      </div>

      <p role="status" :class="hintError ? 'wa-error' : ''">{{ hint }}</p>

      <label>
        {{ manualOnly ? "手动试跑指令" : "触发时注入的指令" }}
        <NInput
          :value="form.prompt"
          type="textarea"
          :rows="3"
          :input-props="{ 'aria-label': manualOnly ? '手动试跑指令' : '触发时注入的指令' }"
          :disabled="saving"
          placeholder="运行测试并总结失败原因"
          @update:value="(v: string) => { form.prompt = v; }"
        />
      </label>

      <div class="wa-select">
        <span>错过策略</span>
        <NSelect
          :value="form.missed_policy"
          :options="MISSED_OPTS"
          :disabled="saving"
          aria-label="错过策略"
          placeholder="请选择"
          @update:value="(v: ScheduledMissedPolicy) => { form.missed_policy = v; }"
        />
      </div>
      <p>{{ manualOnly ? "此后端仅保存错过策略，不会自动补跑。" : `自动调度生效时：${missedDesc}` }}</p>

      <p v-if="failure" role="alert" class="wa-error">{{ failureText || "保存失败，请核对会话、触发时间和任务列表后重试。" }}</p>
    </div>

    <template #footer>
      <div class="wa-footer">
        <NButton :disabled="saving" @click="close">取消</NButton>
        <NButton
          type="primary"
          :disabled="!data || !canSubmitSession || checking || saving"
          :loading="saving"
          @click="void submit()"
        >
          {{ editing ? "保存修改" : "创建" }}
        </NButton>
      </div>
    </template>
  </NModal>
</template>
