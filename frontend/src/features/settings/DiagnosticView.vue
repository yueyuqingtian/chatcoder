<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
/** S19 系统诊断设置页：显式运行检查、只看异常筛选、按工作区或全局二次确认清理 checkpoint 快照。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef } from "vue";
import { NButton, NModal, NSpin } from "naive-ui";
import { cleanupMessage, diagnostics, withoutCheckpointInventory, type DiagnosticsHost, type Snapshot } from "../../core/diagnostics";
import { perfAllocator, type PerfSnapshot } from "../../core-plugins/perfAllocator";
import { disposeHighlights } from "../../native-stream/highlight";
import { disposeMarkdownWorkers } from "../../native-stream/markdownWorker";
import DadaEmpty from "../../design/DadaEmpty.vue";
import MigrationReview from "./MigrationReview.vue";
import "../../plugins/diagnostics.css";
import "../../design/reportDesk.css";

defineOptions({ name: "DiagnosticView" });
const props = defineProps<{ host: DiagnosticsHost }>();

type Report = ReturnType<typeof diagnostics>;
type CleanupChoice = {
  report:Report;
  target:Snapshot|"all";
  actions:{onPositiveClick:()=>Promise<void>; onNegativeClick:()=>void; "onUpdate:show":(visible:boolean)=>void};
};

const report = shallowRef<Report>();
const perfStats = shallowRef<PerfSnapshot>(perfAllocator.snapshot());
const memSnapshot = shallowRef<Awaited<ReturnType<NonNullable<NonNullable<Window["chatcoderAPI"]>["getMemorySnapshot"]>>>>(null);
const reclaimingMem = ref(false);
const cacheNotice = ref("");
// 分配器照常运行；只有手动进入开发者性能视图，才把内部帧指标插到诊断报告。
function metricsRequested(){
  try{return new URLSearchParams(location.search).get('settings-metrics')==='1' ||
    localStorage.getItem('chatcoder.perf-diagnostics.v1')==='on';}catch{return false;}
}
const showPerfMetrics=metricsRequested();

async function refreshMemorySnapshot() {
  try {
    const snap = await window.chatcoderAPI?.getMemorySnapshot?.();
    if (active && snap) memSnapshot.value = snap;
  } catch { /* 非桌面环境静默跳过 */ }
}

onMounted(() => { void refreshMemorySnapshot(); });

// plan-r0108-15：一键释放前端冷缓存 + 闲置 Worker + Chromium 缓存 + Windows 冷工作集内存页。
async function releaseFrontendCaches() {
  if (reclaimingMem.value) return;
  reclaimingMem.value = true;
  try {
    const evicted = perfAllocator.trimCaches(0);
    disposeHighlights();
    disposeMarkdownWorkers();
    const res = await window.chatcoderAPI?.reclaimMemory?.("deep");
    perfStats.value = perfAllocator.snapshot();
    if (res?.after) memSnapshot.value = res.after;
    else await refreshMemorySnapshot();
    const freed = res?.ok && typeof res.reclaimedWsMb === "number" ? `，释放工作集约 ${res.reclaimedWsMb} MB` : "";
    const trimmed = res?.ok && res.trimmedProcesses ? `（裁剪 ${res.trimmedProcesses} 个进程）` : "";
    cacheNotice.value = evicted > 0
      ? `已清理 ${evicted} 项前端缓存并回收闲置后台线程${freed}${trimmed}。`
      : `已回收闲置后台线程与浏览器缓存${freed}${trimmed}。`;
  } catch {
    cacheNotice.value = "已完成前端缓存与后台线程回收。";
  } finally {
    if (active) reclaimingMem.value = false;
  }
}
const busy = ref<"check" | "clean" | "">("");
const scope = shallowRef<CleanupChoice>();
const result = ref("");
const failure = ref("");
const warningsOnly = ref(false);
let active = true;

onBeforeUnmount(() => {
  active = false;
  scope.value = undefined;
});

const canClean = computed(() => !busy.value && !failure.value && report.value?.checkpointInventory === "available" &&
  report.value.snapshots.length > 0);
function openCleanup(target:Snapshot|"all") {
  const data = report.value;
  if (!active || !data || !canClean.value || (target !== "all" && !data.snapshots.includes(target))) return;
  const cancel = () => { if (scope.value === choice) scope.value = undefined; };
  const choice:CleanupChoice = {report:data,target,actions:{
    onPositiveClick:()=>clear(choice),
    onNegativeClick:cancel,
    "onUpdate:show":visible=>{if (!visible) cancel();},
  }};
  scope.value = choice;
}
function invalidateInventory() {
  scope.value = undefined;
  if (report.value) report.value = withoutCheckpointInventory(report.value);
}


const failedCount = computed(() => report.value?.rows.filter(row => !row.ok && !row.skipped).length ?? 0);
const checkHeadline = computed(() => {
  const data = report.value;
  if (!data) return "";
  const n = data.rows.filter(row => !row.skipped).length;
  if (!n && data.rows.length) return "当前系统没有适用的检查项";
  const fail = n - data.passed;
  if (!n) return "未收到检查项";
  return fail ? `${fail} 项需关注 · ${data.passed} 项正常` : `全部 ${n} 项正常`;
});
const visibleRows = computed(() => {
  const rows = report.value?.rows ?? [];
  return warningsOnly.value ? rows.filter((row) => !row.ok && !row.skipped) : rows;
});

async function check() {
  const data = diagnostics(await props.host.analyze());
  if (active) {
    report.value = data;
    perfStats.value = perfAllocator.snapshot();
    warningsOnly.value = false;
  }
}

async function run() {
  if (!active || busy.value) return;
  scope.value = undefined;
  busy.value = "check";
  result.value = "";
  failure.value = "";
  try {
    await check();
  } catch {
    if (active) {
      invalidateInventory();
      failure.value = "无法获取诊断结果，请确认本地服务正在运行后重试。";
    }
  } finally {
    if (active) busy.value = "";
  }
}

async function clear(choice:CleanupChoice) {
  if (scope.value !== choice) return;
  scope.value = undefined;
  if (!active || !canClean.value || report.value !== choice.report) return;
  const {target} = choice;
  if (target !== "all" && !choice.report.snapshots.includes(target)) return;
  busy.value = "clean";
  result.value = "";
  failure.value = "";
  try {
    if (target !== "all" && !target.workspace.trim()) throw new Error("工作区无效");
    const outcome = await props.host.clean(target === "all" ? undefined : target.workspace);
    if (!active) return;
    result.value = cleanupMessage(outcome, target === "all" ? undefined : target.retention_days);
    await check();
  } catch {
    if (active) {
      invalidateInventory();
      failure.value = result.value ? "清理后刷新失败，请重新运行诊断。" : "未确认清理结果，请先重新运行诊断。";
    }
  } finally {
    if (active) busy.value = "";
  }
}

function sizeShare(item: Snapshot, total: number) {
  if (!total || !Number.isFinite(item.size_mb) || item.size_mb < 0) return null;
  const ratio = Math.min(100, Math.round((item.size_mb * 1000) / total) / 10);
  const value = !ratio && item.size_mb ? "< 0.1%" : `${ratio}%`;
  return { ratio, value };
}
</script>

<template>
  <div class="wb-diagnostics" :aria-busy="Boolean(busy)" data-native-settings="diagnostics">
    <Teleport defer to="#native-page-actions">
      <NButton type="primary" size="small" :disabled="Boolean(busy)" @click="void run()"><SettingIcon name="tool"/>运行诊断</NButton>
    </Teleport>
    <div v-if="!report && !busy" class="ui-card dg-empty-card"><DadaEmpty heading="尚未运行诊断" body="嗒嗒会检查 Git、运行时与存储状态">
      <NButton size="small" @click="void run()"><SettingIcon name="tool"/>开始检查</NButton>
    </DadaEmpty></div>
    <div v-if="busy" class="dg-wait" role="status">
      <NSpin :size="14" />{{ busy === "clean" ? "正在清理并刷新…" : "正在检查…" }}
    </div>

    <p v-if="result" role="status">{{ result }}</p>
    <p v-if="failure" role="alert" class="warning">{{ failure }}</p>

    <section v-if="report" class="dg-group" aria-label="检查结果">
      <header>
        <h3 role="status">{{ checkHeadline }}</h3>
        <NButton
          v-if="failedCount > 0 && report.passed > 0"
          class="dg-filter"
          size="small"
          secondary
          :disabled="Boolean(busy)"
          :aria-pressed="warningsOnly"
          :type="warningsOnly ? 'primary' : 'default'"
          @click="warningsOnly = !warningsOnly"
        >
          只看异常
        </NButton>
      </header>
      <div
        v-for="(row, i) in visibleRows"
        :key="i"
        class="dg-row"
        :data-check="row.skipped ? 'skip' : row.ok ? 'ok' : 'attention'"
      >
        <div>
          <strong>{{ row.name }}</strong>
          <p v-if="row.detail">{{ row.detail }}</p>
        </div>
        <span :class="['dg-state', row.skipped ? '' : row.ok ? 'pass' : 'warning']">{{ row.skipped ? (row.skipLabel ?? "不适用") : row.ok ? "正常" : "异常" }}</span>
      </div>
    </section>

    <section class="dg-group" aria-label="内存与缓存维护">
      <header>
        <h3>内存与缓存维护</h3>
        <NButton size="small" secondary :loading="reclaimingMem" :disabled="Boolean(busy) || reclaimingMem" @click="void releaseFrontendCaches()">立即回收内存</NButton>
      </header>
      <div class="dg-row">
        <div>
          <strong>前端会话与解析缓存</strong>
          <p>当前注册会话 {{ perfStats.sessions }} 个 · 累计自动回收 {{ perfStats.cacheEvictions }} 项；后台代码高亮与 Markdown 线程空闲 60 秒自动退出；桌面端每分钟自动巡检并在最小化 15 秒后回收闲置内存。</p>
          <p v-if="cacheNotice" role="status">{{ cacheNotice }}</p>
        </div>
        <span class="dg-state pass">{{ perfStats.degradeLevel === 0 ? "流畅" : `自适应 L${perfStats.degradeLevel}` }}</span>
      </div>
      <div v-if="memSnapshot" class="dg-row">
        <div>
          <strong>桌面端进程内存（{{ memSnapshot.processCount }} 个进程）</strong>
          <p>物理工作集 {{ memSnapshot.wsTotalMb }} MB · 私有提交 {{ memSnapshot.pmTotalMb }} MB · GPU {{ memSnapshot.gpuWsMb }} / {{ memSnapshot.gpuPmMb }} MB · 自动回收 {{ memSnapshot.totalReclaims }} 次</p>
        </div>
        <span :class="['dg-state', memSnapshot.wsTotalMb > 1024 ? 'warning' : 'pass']">{{ Math.round(memSnapshot.wsTotalMb) }} MB</span>
      </div>
    </section>

    <section v-if="showPerfMetrics && perfStats" class="dg-group" aria-label="前端渲染引擎">
      <header><h3>前端渲染指标（当前窗口）</h3></header>
      <div class="dg-row">
        <div>
          <strong>目标刷新率 / 背压档位</strong>
          <p>Active {{ perfStats.tierCounts[0] }} · Visible {{ perfStats.tierCounts[1] }} · Background {{ perfStats.tierCounts[2] }} · 徽标合批 {{ perfStats.badgeFlushes }} 次 · 缓存回收 {{ perfStats.cacheEvictions }} 项</p>
        </div>
        <span class="dg-state pass">{{ perfStats.targetHz }}Hz · L{{ perfStats.degradeLevel }}</span>
      </div>
      <div class="dg-row">
        <div>
          <strong>最近帧率 / 长任务</strong>
          <p>仅反映本地前端窗口采样，不包含后端延迟分位或熔断指标。</p>
        </div>
        <span :class="['dg-state', perfStats.lastLongTaskMs > 33 ? 'warning' : 'pass']">{{ Math.round(perfStats.lastFps) }}fps · {{ Math.round(perfStats.lastLongTaskMs) }}ms</span>
      </div>
    </section>

    <MigrationReview v-if="report?.pending.length" :items="report.pending" :host="host"
      :disabled="Boolean(busy || failure)" @refresh="void run()" />
    <section v-if="report?.checkpointInventory === 'unavailable'" class="dg-group" aria-label="Checkpoint 存储">
      <header><h3>Checkpoint 快照</h3></header>
      <p role="alert" class="warning">快照未核对。请重新运行诊断，确认快照清单后再清理。</p>
    </section>
    <section v-else-if="report?.checkpointInventory === 'available' && report.snapshots.length"
      class="dg-group" aria-label="Checkpoint 存储">
      <header>
        <h3>Checkpoint 快照</h3>
        <NButton
          secondary
          size="small"
          :disabled="!canClean"
          aria-label="清理 checkpoint"
          @click="openCleanup('all')"
        >
          清理 checkpoint
        </NButton>
      </header>
      <p>{{ report.files }} 个文件 · {{ Number(report.megabytes.toFixed(2)) }} MB · .chatcoder/checkpoints</p>
      <div v-for="(item, i) in report.snapshots" :key="i" class="dg-row">
        <div>
          <strong class="dg-path">{{ item.workspace }}</strong>
          <p>
            {{ item.file_count }} 个文件 · {{ item.size_mb }} MB{{ item.orphan_count ? ` · ${item.orphan_count} 个无关联快照` : "" }}
          </p>
          <div v-if="sizeShare(item, report.megabytes)" class="dg-share">
            <span aria-hidden="true"><i :style="{ width: `${sizeShare(item, report.megabytes)!.ratio}%` }" /></span>
            <small>占快照总量 {{ sizeShare(item, report.megabytes)!.value }}</small>
          </div>
        </div>
        <NButton
          quaternary
          size="small"
          :disabled="!canClean"
          :aria-label="`清理 ${item.workspace}`"
          @click="openCleanup(item)"
        >
          清理
        </NButton>
      </div>
    </section>

    <NModal
      v-if="scope && canClean && report === scope.report"
      :show="true"
      preset="dialog"
      type="error"
      title="清理 checkpoint？"
      :content="`${scope.target === 'all' ? '所有活跃工作区' : scope.target.workspace}：只清理无关联、已过期或超量的快照。删除后无法恢复。`"
      positive-text="确认清理"
      negative-text="取消"
      v-bind="scope.actions"
    />
  </div>
</template>
