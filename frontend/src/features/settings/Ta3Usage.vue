<script setup lang="ts">
import DadaMascot from "../../design/DadaMascot.vue";
/** Ta+3「额度与用量」区块（1:1 复刻 client/src/components/settings/Ta3QuotaSection.tsx + Ta3UsageTrendChart.tsx）。
 *  - 自动加载额度、模型状态与趋势图（含骨架占位，避免高度跳动）；
 *  - 套餐/并发上限/到期日期、两列进度条卡片、服务端时间基准 30s 倒计时、自助重置说明；
 *  - 自动重置开关（auto_reset_on_quota_exceeded / auto_overdraft_on_quota_exceeded）；
 *  - 复用纯 SVG UsageTrendChart 柱状图（--accent 动态取色 + 按天/按月切换 + 悬停浮层 + 合计脚注）；
 *  - 模型状态卡片含快照时间、倍率角标、负载分级徽标、响应耗时、原因本地化与错峰提示。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { NButton, NCheckbox, NInput, NModal, NTooltip } from "naive-ui";
import {
  api,
  type Ta3ModelStatusModelOut,
  type Ta3ModelStatusOut,
  type Ta3QuotaTrendOut,
  type Ta3QuotaWindowOut,
} from "../../../../client/src/api/client";
import { fmtTokens } from "../../../../client/src/components/settings/usage/chartUtils";
import { ta3, type Quota } from "../../adapters/ta3";
import UsageTrendChart, { type TrendSeries } from "./UsageTrendChart.vue";

const props = defineProps<{ id: number; account: { label: string; orgId: string }; disabled: boolean }>();
const emit = defineEmits<{ busy: [state: boolean] }>();

const QUOTA_WARN_PERCENT = 80;
const QUOTA_EXHAUSTED_PERCENT = 100;

const LOAD_GRADE_TEXT: Record<string, string> = {
  GRAY: "不可用",
  RED: "负载高",
  YELLOW: "负载一般",
  GREEN: "可用",
};

const LOAD_REASON_TEXT: Record<string, string> = {
  no_available_upstream: "上游无可用通道",
  provider_quota_exhausted: "上游额度耗尽",
  high_error_rate: "错误率偏高",
  concurrency_saturated: "并发已满",
  provider_quota_high: "上游额度紧张",
  elevated_error_rate: "错误率升高",
  concurrency_busy: "并发繁忙",
};

function readAccentRgb(): string {
  const fallback = "#5B7BE0";
  if (typeof document === "undefined") return fallback;
  try {
    const probe = document.createElement("span");
    probe.style.display = "none";
    probe.style.color = "var(--accent)";
    document.body.appendChild(probe);
    const computedColor = getComputedStyle(probe).color;
    probe.remove();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 1;
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) return fallback;
    ctx.fillStyle = fallback;
    ctx.fillStyle = computedColor || fallback;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    return `rgb(${r}, ${g}, ${b})`;
  } catch {
    return fallback;
  }
}

function toNumberOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}
function toPositiveEpoch(v: unknown): number {
  const n = toNumberOrNull(v);
  return n !== null && n > 0 ? n : 0;
}
function resolveTone(pct: number | null) {
  if (pct === null) return "unlimited";
  if (pct >= QUOTA_EXHAUSTED_PERCENT) return "danger";
  if (pct >= QUOTA_WARN_PERCENT) return "warn";
  return "normal";
}
function formatPercentText(pct: number | null): string {
  return pct === null ? "不限" : `${pct.toFixed(1)}%`;
}
function formatDurationText(remainMs: number | null): string {
  if (remainMs === null) return "";
  if (remainMs <= 0) return "即将重置";
  const totalMinutes = Math.ceil(remainMs / 60_000);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;
  if (days > 0) return `${days} 天 ${hours} 小时`;
  if (hours > 0) return `${hours} 小时 ${minutes} 分`;
  return `${minutes} 分钟`;
}
function formatClockText(epochMs: number, nowMs: number): string {
  const target = new Date(epochMs);
  const now = new Date(nowMs);
  const sameDay =
    target.getFullYear() === now.getFullYear()
    && target.getMonth() === now.getMonth()
    && target.getDate() === now.getDate();
  const time = `${String(target.getHours()).padStart(2, "0")}:${String(target.getMinutes()).padStart(2, "0")}`;
  return sameDay
    ? time
    : `${String(target.getMonth() + 1).padStart(2, "0")}-${String(target.getDate()).padStart(2, "0")} ${time}`;
}
function describeSelfReset(w: Ta3QuotaWindowOut): string {
  if (w.selfResetEnabled !== true) return "";
  if (w.resetPending === true) return "已有重置申请待管理员审批";
  const max = toNumberOrNull(w.selfResetMax);
  const remain = toNumberOrNull(w.selfResetRemain);
  if (max === null || max < 0 || (remain !== null && remain < 0)) {
    return String(w.selfResetHint || "自助重置次数不限");
  }
  const resolved = remain !== null
    ? Math.max(0, remain)
    : Math.max(0, max - (toNumberOrNull(w.selfResetUsed) ?? 0));
  return `还可自助重置 ${resolved} 次`;
}
function describeModelHint(hint: string, m: Ta3ModelStatusModelOut): string {
  switch (hint) {
    case "off_peak_cheaper": {
      const clock = /(\d{2}:\d{2})/.exec(String(m.rate?.nextChangeAt || ""))?.[1] || "";
      const nextMult = toNumberOrNull(m.rate?.nextMultiplier);
      const multText = nextMult !== null ? ` ${nextMult.toFixed(1)}×` : "";
      return clock
        ? `${clock} 后进入低峰${multText}，错峰使用更省额度`
        : "稍后进入更低倍率时段，错峰使用更省额度";
    }
    case "busy_defer": return "当前负载较高，建议稍后再试或更换模型";
    case "unavailable": return "当前不可用，请选择其他模型";
    default: return "";
  }
}
function gradeClass(grade: string): string {
  if (grade === "GREEN") return "ok";
  if (grade === "YELLOW" || grade === "RED") return "warn";
  if (grade === "GRAY") return "err";
  return "muted";
}

const quota = shallowRef<Quota>();
const modelStatus = shallowRef<Ta3ModelStatusOut>();
const trend = shallowRef<Ta3QuotaTrendOut>();
const trendPeriod = ref<"DAILY" | "MONTHLY">("DAILY");
const loading = ref(false);
const error = ref("");
const notice = ref("");
const actionBusy = ref(false);
const autoReset = ref(false);
const settingsReady = ref(false);
const tick = ref(0);
const accent = ref(readAccentRgb());
const targetWindow = ref<"" | "DAILY" | "WEEKLY" | "MONTHLY">("");
const remark = ref("");

let alive = true;
let reqSeq = 0;
let timer = 0;
let mo: MutationObserver | undefined;

const locked = computed(() => props.disabled || actionBusy.value);

const trendError=ref(""), stateError=ref("");
let periodSeq=0;
let queue=Promise.resolve();
// plan-fix21-1 同一供应商一次只能执行一个账号请求，切换时跳过过期任务。
function enqueue(work:()=>Promise<void>){
  queue=queue.then(work,work);
  return queue;
}
function loadCore(force = false) {
  const id=props.id, seq=++reqSeq;
  const valid=()=>alive && seq===reqSeq && props.id===id;
  loading.value=true;
  error.value=stateError.value="";
  emit("busy",true);
  return enqueue(async()=>{
    if(!valid())return;
    try { const q=await ta3.quota(id); if(valid())quota.value=q; }
    catch(e){if(valid())error.value=e instanceof Error?e.message:"额度读取失败，请刷新重试。";}
    if(!valid())return;
    try {const ms=await ta3.models(id,{force}); if(valid())modelStatus.value=ms;}
    catch(e){if(valid())stateError.value=e instanceof Error?e.message:"模型状态读取失败，请刷新重试。";}
    finally{if(valid()){loading.value=false;emit("busy",false);}}
  });
}
function loadTrend(period:"DAILY"|"MONTHLY"){
  const id=props.id,seq=++periodSeq;
  trendError.value="";
  return enqueue(async()=>{
    if(!alive || seq!==periodSeq)return;
    try{const res=await ta3.trend(id,{period});if(alive && seq===periodSeq)trend.value=res;}
    catch(e){if(alive && seq===periodSeq)trendError.value=e instanceof Error?e.message:"趋势读取失败，请刷新重试。";}
  });
}
async function refresh(){
  void loadCore(true);
  await loadTrend(trendPeriod.value);
}
function switchPeriod(p:"DAILY"|"MONTHLY"){
  if(p===trendPeriod.value)return;
  trend.value=undefined;
  trendPeriod.value=p;
  void loadTrend(p);
}

async function loadSettings() {
  try {
    const g = await api.getGlobalSettings();
    if (!alive) return;
    autoReset.value = g.auto_reset_on_quota_exceeded === true || g.auto_overdraft_on_quota_exceeded === true;
    settingsReady.value = true;
  } catch {
    if (alive) settingsReady.value = false;
  }
}

async function toggleAutoReset(next: boolean) {
  autoReset.value = next;
  try {
    await api.setGlobalSettings({
      auto_reset_on_quota_exceeded: next,
      auto_overdraft_on_quota_exceeded: next,
    });
    notice.value = next
      ? "已开启自动重置：模型请求报错且某窗口额度已用尽时，自动提交一次重置（日窗走透支本周额度）。"
      : "已关闭自动重置";
  } catch (e) {
    autoReset.value = !next;
    notice.value = `保存自动重置配置失败：${e instanceof Error ? e.message : String(e)}`;
  }
}

watch(() => props.id, () => {
  quota.value = undefined;
  modelStatus.value = undefined;
  trend.value = undefined;
  trendPeriod.value = "DAILY";
  void loadCore(false);
  void loadTrend("DAILY");
});

onMounted(() => {
  void loadCore(false);
  void loadTrend("DAILY");
  void loadSettings();
  timer = window.setInterval(() => { tick.value++; }, 30_000);
  if (typeof MutationObserver !== "undefined") {
    mo = new MutationObserver(() => {
      const next = readAccentRgb();
      if (next !== accent.value) accent.value = next;
    });
    mo.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-world", "style"] });
  }
});

onBeforeUnmount(() => {
  alive = false;
  clearInterval(timer);
  mo?.disconnect();
  emit("busy", false);
});

const windows = computed(() => {
  void tick.value;
  const nowMs = Date.now();
  const serverTime = toPositiveEpoch(quota.value?.serverTimeEpochSeconds);
  const offsetMs = serverTime > 0 ? serverTime * 1000 - nowMs : 0;
  return (quota.value?.windows || []).map((raw, index) => {
    const percentUsed = toNumberOrNull(raw.percentUsed);
    const resetEpochSeconds = toPositiveEpoch(raw.resetEpochSeconds);
    const remainMs = resetEpochSeconds ? resetEpochSeconds * 1000 - (nowMs + offsetMs) : null;
    const winKey = String(raw.window || raw.key || "").toUpperCase() as "DAILY" | "WEEKLY" | "MONTHLY" | "";
    const unlimited = percentUsed === null;
    const exhausted = percentUsed !== null && percentUsed >= QUOTA_EXHAUSTED_PERCENT;
    const canResetNow = !unlimited && exhausted && !!quota.value?.grant && (
      winKey === "DAILY" ? raw.canOverdraft !== false : raw.canReset !== false && raw.resetPending !== true
    );
    const resetLabel = winKey === "DAILY"
      ? "重置（透支本周额度）"
      : winKey === "MONTHLY" ? "重置（刷新本月额度）" : "重置（刷新本周额度）";
    const blockedReason = unlimited
      ? ""
      : !exhausted
        ? `额度未用尽（当前 ${formatPercentText(percentUsed)}），达到 100% 后才可重置`
        : !quota.value?.grant ? "请先刷新额度后再提交操作"
        : "当前窗口暂不支持重置（服务端未开放该操作）";
    return {
      key: String(raw.key || raw.window || index),
      winKey,
      label: String(raw.label || raw.key || raw.window || `窗口 ${index + 1}`),
      unlimited,
      exhausted,
      tone: resolveTone(percentUsed),
      percentText: formatPercentText(percentUsed),
      progressWidth: percentUsed === null ? 0 : Math.min(100, Math.max(0, percentUsed)),
      resetMomentText: resetEpochSeconds ? formatClockText(resetEpochSeconds * 1000, nowMs + offsetMs) : "",
      countdownText: formatDurationText(remainMs),
      selfResetText: describeSelfReset(raw),
      canResetNow,
      resetLabel,
      resetTitle: winKey === "DAILY" ? "透支本周额度以恢复今日可用量" : "提交额度重置（立即生效或转人工审批）",
      blockedReason,
    };
  });
});

const planName = computed(() => String(quota.value?.plan?.planName || ""));
const concurrencyLimit = computed(() => toNumberOrNull(quota.value?.concurrency?.limit));
const planEndEpoch = computed(() => toNumberOrNull(quota.value?.plan?.endEpochSeconds));

const trendPoints = computed(() =>
  (trend.value?.points || [])
    .map(p => ({
      date: String(p.date || ""),
      label: String(p.date || "").slice(5),
      requestCount: toNumberOrNull(p.requestCount) ?? 0,
      tokenCount: toNumberOrNull(p.tokenCount) ?? 0,
    }))
    .filter(p => p.date),
);
const totalRequests = computed(() => trendPoints.value.reduce((s, p) => s + p.requestCount, 0));
const totalTokens = computed(() => trendPoints.value.reduce((s, p) => s + p.tokenCount, 0));
const trendKeys = computed(() => trendPoints.value.map(p => p.date));
const trendByDate = computed(() => new Map(trendPoints.value.map(p => [p.date, p])));
const trendSeries = computed<TrendSeries[]>(() => [
  {
    display_name: trendPeriod.value === "MONTHLY" ? "每月 token" : "每日 token",
    color: accent.value,
    record: Object.fromEntries(trendPoints.value.map(p => [p.date, p.tokenCount])),
  },
]);

const modelsView = computed(() =>
  (modelStatus.value?.models || []).map(m => {
    const grade = String(m.load?.grade || "").toUpperCase();
    const mult = toNumberOrNull(m.rate?.currentMultiplier);
    const latency = toNumberOrNull(m.load?.latencyP50Ms);
    const reasons = (m.load?.reasons || []).map(r => LOAD_REASON_TEXT[String(r)]).filter(Boolean);
    return {
      key: String(m.model || m.displayName || ""),
      name: String(m.displayName || m.model || ""),
      showMultiplier: mult !== null && mult !== 1,
      multiplierText: mult !== null ? `${mult.toFixed(1)}×` : "",
      grade,
      gradeText: LOAD_GRADE_TEXT[grade] || "",
      latencyText: latency !== null ? `近 1 小时响应 ${(latency / 1000).toFixed(1)}s` : "近 1 小时无请求",
      reasonsText: reasons.join("、"),
      hintText: describeModelHint(String(m.hint || ""), m),
    };
  }),
);

async function applyReset() {
  const code = targetWindow.value;
  const grant = quota.value?.grant;
  targetWindow.value = "";
  if (!grant || !code || locked.value) return;
  actionBusy.value = true;
  emit("busy", true);
  notice.value = "";
  try {
    const reply = await ta3.change(props.id, code, remark.value.trim(), grant);
    if (!alive) return;
    if (reply.status === "APPLIED") notice.value = "额度操作已生效，正在刷新额度…";
    else if (reply.status === "PENDING") notice.value = "已提交，等待管理员审批。";
    else throw Error();
    await refresh();
  } catch {
    if (alive) notice.value = "结果未确认，请先刷新额度后再决定是否重试。";
  } finally {
    if (alive) {
      actionBusy.value = false;
      remark.value = "";
      emit("busy", false);
    }
  }
}
</script>

<template>
  <!-- plan-r0108-13：移除冗余 .models-section 避免与外层双重嵌套叠出 ~100px 空隙；模型状态改为紧凑网格卡。 -->
  <div class="ta3-quota" aria-label="Ta+3 额度与用量">
    <div class="ta3-q-toolbar">
      <div class="ta3-q-title-group">
        <span class="ta3-q-subhead">额度与用量</span>
        <div v-if="quota" class="ta3-q-plan">
          <span class="ta3-q-meta-chip">{{ planName || "未分配套餐" }}</span>
          <span v-if="concurrencyLimit !== null && concurrencyLimit > 0" class="ta3-q-meta-chip">并发上限 {{ concurrencyLimit }}</span>
          <span v-if="planEndEpoch !== null && planEndEpoch > 0" class="ta3-q-meta-chip">{{ new Date(planEndEpoch * 1000).toLocaleDateString() }} 到期</span>
        </div>
      </div>
      <div class="ta3-q-toolbar-end">
        <NTooltip>
          <template #trigger>
            <span class="ta3-q-auto-wrap">
              <NCheckbox :checked="autoReset" :disabled="!settingsReady" @update:checked="toggleAutoReset">
                超额自动重置
              </NCheckbox>
            </span>
          </template>
          开启后：模型请求报错且某窗口额度已用尽（≥100%）时自动提交一次重置（日窗走透支本周额度）。
        </NTooltip>
        <NButton size="tiny" quaternary :disabled="locked || loading" @click="refresh">刷新</NButton>
      </div>
    </div>

    <p v-if="error" class="models-err" role="alert">{{ error }}</p>
    <p v-if="notice" class="ta3-q-notice" role="status">{{ notice }}</p>

    <div v-if="!error && loading && !quota" class="ta3-q-skeleton" aria-label="正在加载额度信息" role="status">
      <div class="ta3-q-windows">
        <span class="ta3-sk" style="height: 92px" />
        <span class="ta3-sk" style="height: 92px" />
      </div>
    </div>

    <template v-if="quota">
      <div class="ta3-q-windows">
        <div v-for="w in windows" :key="w.key" class="ta3-q-win" :class="'tone-' + w.tone">
          <div class="ta3-q-win-head">
            <span class="ta3-q-win-label">{{ w.label }}</span>
            <span class="ta3-q-win-pct">{{ w.percentText }}</span>
          </div>
          <div v-if="!w.unlimited" class="ta3-q-bar">
            <div class="ta3-q-bar-fill" :style="{ width: w.progressWidth + '%' }" />
          </div>
          <div class="ta3-q-win-foot">
            {{ [w.resetMomentText ? `下次重置 ${w.resetMomentText}` : "", w.countdownText ? `剩 ${w.countdownText}` : "", w.selfResetText].filter(Boolean).join(" · ") || "\u00a0" }}
          </div>
          <div v-if="w.winKey === 'DAILY' && w.exhausted && !w.unlimited" class="ta3-q-hint warn">
            今日额度已用尽，可等待明日自动重置或点击下方透支本周额度。
          </div>
          <div v-if="!w.unlimited && w.winKey" class="ta3-q-win-actions">
            <NTooltip>
              <template #trigger>
                <span>
                  <NButton size="tiny" :disabled="locked || !w.canResetNow" @click="targetWindow = w.winKey; remark = ''">
                    {{ actionBusy ? "正在提交…" : w.resetLabel }}
                  </NButton>
                </span>
              </template>
              {{ w.canResetNow ? w.resetTitle : w.blockedReason }}
            </NTooltip>
            <small v-if="!w.canResetNow" class="ta3-q-muted">用满 100% 后可重置</small>
          </div>
        </div>
        <div v-if="!windows.length" class="ta3-q-empty ui-empty"><DadaMascot :size="36"/>暂无额度窗口数据</div>
      </div>
    </template>

    <div class="ta3-q-trend">
      <div class="ta3-q-trend-head">
        <div class="ta3-q-trend-title-row">
          <span class="ta3-q-trend-title">用量趋势</span>
          <span v-if="trendPoints.length > 0" class="ta3-q-trend-summary">
            合计 {{ totalRequests.toLocaleString("zh-CN") }} 次请求 · {{ fmtTokens(totalTokens) }} token
          </span>
        </div>
        <div class="ta3-q-seg" role="tablist" aria-label="趋势周期">
          <button type="button" role="tab" :aria-selected="trendPeriod === 'DAILY'" :class="{ active: trendPeriod === 'DAILY' }" @click="switchPeriod('DAILY')">按天</button>
          <button type="button" role="tab" :aria-selected="trendPeriod === 'MONTHLY'" :class="{ active: trendPeriod === 'MONTHLY' }" @click="switchPeriod('MONTHLY')">按月</button>
        </div>
      </div>
      <div class="ta3-q-trend-body">
        <template v-if="trendPoints.length > 0">
          <UsageTrendChart
            :series="trendSeries"
            :keys="trendKeys"
            kind="bar"
            :tick-label="k => trendByDate.get(k)?.label ?? k.slice(5)"
            :tip-title="k => k"
            :tip-extra="k => { const pt = trendByDate.get(k); return pt ? `请求 ${pt.requestCount} 次` : null; }"
          />
        </template>
        <span v-else-if="loading && !error" class="ta3-sk" style="width: 100%; height: 200px" />
        <p v-else-if="trendError" class="ta3-q-muted" role="status">{{ trendError }}</p>
        <div v-else class="ta3-q-empty ui-empty"><DadaMascot :size="36"/>暂无趋势数据</div>
      </div>
    </div>

    <div class="ta3-q-models">
      <div class="ta3-q-models-head">
        <span class="ta3-q-subhead">模型状态</span>
        <small v-if="modelStatus?.generatedAt" class="ta3-q-muted">快照 {{ modelStatus.generatedAt }}</small>
      </div>
      <div v-if="modelsView.length" class="ta3-q-model-grid">
        <div v-for="m in modelsView" :key="m.key" class="ta3-q-model">
          <div class="ta3-q-model-head">
            <span class="ta3-q-model-name">{{ m.name }}</span>
            <span v-if="m.showMultiplier" class="ta3-q-tag">{{ m.multiplierText }}</span>
            <span v-if="m.gradeText" class="ta3-q-badge" :class="gradeClass(m.grade)">{{ m.gradeText }}</span>
          </div>
          <div class="ta3-q-model-desc">
            {{ m.latencyText }}{{ m.reasonsText ? ` · ${m.reasonsText}` : "" }}
          </div>
          <div v-if="m.hintText" class="ta3-q-hint">{{ m.hintText }}</div>
        </div>
      </div>
      <p v-else-if="stateError" class="ta3-q-muted" role="status">{{ stateError }}</p>
      <div v-else class="ta3-q-empty ui-empty"><DadaMascot :size="36"/>暂无模型状态数据</div>
    </div>

    <NModal
      :show="!!targetWindow"
      preset="dialog"
      type="warning"
      style="width: min(446px, 94vw)"
      :title="targetWindow === 'DAILY' ? '申请当日额度透支？' : targetWindow === 'MONTHLY' ? '申请重置本月额度？' : '申请重置本周额度？'"
      positive-text="确认提交"
      negative-text="取消"
      @positive-click="applyReset"
      @update:show="v => { if (!v) targetWindow = ''; }"
    >
      <p style="line-height: 1.55; margin-bottom: 10px">
        {{ account.label }} · {{ account.orgId }}。操作可能影响可用额度或重置次数，提交后无法在本机撤销。
      </p>
      <NInput v-model:value="remark" placeholder="申请备注（可选）" :maxlength="240" :input-props="{ 'aria-label': '申请备注' }" />
    </NModal>
  </div>
</template>

<style scoped>
.ta3-quota { display: grid; gap: 14px; grid-template-columns: minmax(0, 1fr); min-width: 0; line-height: 1.5; }
.ta3-q-toolbar { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.ta3-q-title-group { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; min-width: 0; }
.ta3-q-subhead { font-size: 13px; font-weight: 600; color: var(--text-1); line-height: 1.4; }
.ta3-q-plan { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.ta3-q-meta-chip {
  display: inline-flex; align-items: center; height: 20px; padding: 0 8px;
  border-radius: 999px; background: var(--bg-hover); color: var(--text-2);
  font-size: 11.5px; line-height: 1.3; font-variant-numeric: tabular-nums;
}
.ta3-q-toolbar-end { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-inline-start: auto; }
.ta3-q-auto-wrap { display: inline-flex; align-items: center; font-size: 12px; color: var(--text-2); }
.ta3-q-muted { color: var(--text-3); font-size: 12px; line-height: 1.45; }
.ta3-q-notice { font-size: 12px; color: var(--text-2); line-height: 1.5; margin: 0; padding: 8px 12px; border-radius: var(--r-md); background: var(--surface, var(--bg-elevated)); border: 1px solid var(--border); }
.ta3-q-windows { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 240px), 1fr)); gap: 10px; }
.ta3-q-win {
  display: flex; flex-direction: column; gap: 8px; padding: 12px 14px; border-radius: var(--r-md);
  background: var(--surface, var(--bg-elevated)); border: 1px solid var(--border);
  --bar: var(--accent); min-width: 0;
}
.ta3-q-win.tone-warn { --bar: var(--warning, #f59e0b); }
.ta3-q-win.tone-danger { --bar: var(--error, #ef4444); }
.ta3-q-win-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; }
.ta3-q-win-label { font-size: 13px; font-weight: 600; color: var(--text-1); line-height: 1.4; }
.ta3-q-win-pct { font-size: 13px; font-weight: 600; font-variant-numeric: tabular-nums; color: var(--bar); line-height: 1.4; }
.ta3-q-win.tone-unlimited .ta3-q-win-pct { color: var(--text-2); }
.ta3-q-bar { height: 6px; border-radius: 999px; background: color-mix(in oklab, var(--text-1) 8%, transparent); overflow: hidden; }
.ta3-q-bar-fill { height: 100%; border-radius: 999px; background: var(--bar); transition: width var(--dur-3) var(--ease-standard); }
.ta3-q-win-foot { font-size: 11.5px; color: var(--text-3); line-height: 1.45; font-variant-numeric: tabular-nums; }
.ta3-q-win-actions { margin-top: auto; padding-top: 2px; display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
.ta3-q-hint { font-size: 11.5px; color: var(--text-2); line-height: 1.45; }
.ta3-q-hint.warn { color: var(--warning, #d97706); }
.ta3-q-trend {
  display: grid; gap: 10px; padding: 12px 14px; border-radius: var(--r-md);
  background: var(--surface, var(--bg-elevated)); border: 1px solid var(--border); min-width: 0;
}
.ta3-q-trend-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.ta3-q-trend-title-row { display: flex; align-items: baseline; gap: 10px; flex-wrap: wrap; min-width: 0; }
.ta3-q-trend-title { font-size: 13px; font-weight: 600; color: var(--text-1); line-height: 1.4; }
.ta3-q-trend-summary { font-size: 11.5px; color: var(--text-3); line-height: 1.4; font-variant-numeric: tabular-nums; }
.ta3-q-seg { display: inline-flex; padding: 2px; border-radius: var(--r-md); background: var(--bg-hover); gap: 2px; flex: none; }
.ta3-q-seg button {
  padding: 3px 10px; border: 0; border-radius: var(--r-md); background: transparent;
  font: inherit; font-size: 12px; color: var(--text-2); cursor: pointer;
  transition: background var(--dur-1) var(--ease-standard), color var(--dur-1) var(--ease-standard);
}
.ta3-q-seg button.active { background: var(--bg-panel); color: var(--text-1); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, .08); }
.ta3-q-trend-body { display: grid; gap: 6px; min-width: 0; }
.ta3-q-models { display: grid; gap: 10px; min-width: 0; }
.ta3-q-models-head { display: flex; align-items: baseline; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.ta3-q-model-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(min(100%, 220px), 1fr));
  gap: 10px;
}
.ta3-q-model {
  display: grid; gap: 4px; padding: 10px 12px; border-radius: var(--r-md);
  background: var(--surface, var(--bg-elevated)); border: 1px solid var(--border);
  min-width: 0; line-height: 1.45;
}
.ta3-q-model-head { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; min-width: 0; }
.ta3-q-model-name { font-size: 12.5px; font-weight: 600; color: var(--text-1); line-height: 1.4; overflow-wrap: anywhere; }
.ta3-q-tag {
  font-size: 11px; padding: 1px 6px; border-radius: 999px;
  background: var(--bg-hover); color: var(--text-2); font-variant-numeric: tabular-nums;
}
.ta3-q-badge { font-size: 11px; padding: 1px 7px; border-radius: 999px; font-weight: 500; margin-inline-start: auto; }
.ta3-q-badge.ok { background: color-mix(in oklab, #22c55e 14%, transparent); color: #16a34a; }
.ta3-q-badge.warn { background: color-mix(in oklab, #f59e0b 15%, transparent); color: #d97706; }
.ta3-q-badge.err { background: color-mix(in oklab, #ef4444 14%, transparent); color: #dc2626; }
.ta3-q-badge.muted { background: var(--bg-hover); color: var(--text-3); }
.ta3-q-model-desc { font-size: 11.5px; color: var(--text-3); line-height: 1.45; font-variant-numeric: tabular-nums; }
.ta3-q-empty { padding: 16px; text-align: center; font-size: 12px; color: var(--text-3); border-radius: var(--r-md); background: var(--surface, var(--bg-elevated)); border: 1px dashed var(--border); }
.ta3-q-skeleton { display: grid; gap: 10px; }
.ta3-sk {
  display: block; border-radius: var(--r-md);
  background: linear-gradient(90deg, var(--bg-hover) 25%, color-mix(in oklab, var(--bg-hover) 55%, transparent) 50%, var(--bg-hover) 75%);
  background-size: 200% 100%; animation: ta3-shimmer 1.4s ease-in-out infinite;
}
@keyframes ta3-shimmer { 0% { background-position: 200% 0; } 100% { background-position: -200% 0; } }
</style>
