<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
import GeneralChoice from "./GeneralChoice.vue";
import UsageRangePicker from "./UsageRangePicker.vue";
/** 使用统计主视图（1:1 复刻 UsagePanel.tsx + UsageRecordsTable.tsx 10 列分组表头与日期分组）。 */
import { computed, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton, NPagination, NSelect, NSkeleton, NTooltip } from "naive-ui";
import {
  classifyUsageError,
  criteria,
  iso,
  pad,
  type RangeMode,
  type Records,
  type Stats,
  type UsageFailureKind,
  type UsageHost,
} from "../../core/usage";
import { minimalMotion } from "../../core/motion";
import PrintGuide from "../../design/PrintGuide.vue";
import { useEnglish } from "../../theme";
import { usageCopy } from "../../plugins/usageCopy";
import { count, seconds, speed } from "../../plugins/usageGraph";
import UsageOverview from "./UsageOverview.vue";
import "../../plugins/usage.css";
import "../../design/usageDesk.css";

const props = defineProps<{ host: UsageHost }>();

const english = useEnglish();
const copy = computed(() => usageCopy(english.value));
const mode = ref<RangeMode>("today");
const provider = ref("");
const range = shallowRef<[number, number] | null>(null);
const page = ref(1);
const active = ref<"stats" | "records">("stats");
const view = ref<HTMLElement>();
const stats = shallowRef<Stats>();
const records = shallowRef<Records>();
const providers = shallowRef<string[]>([]);
const loading = ref(false);
const errorKind = ref<UsageFailureKind | null>(null);
const refresh = ref(0);

let controller: AbortController | undefined;
let seq = 0;

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
function dayLabel(dayIso: string): string {
  const [y, m, d] = dayIso.split("-").map(Number);
  if (!y || !m || !d) return dayIso;
  const now = new Date();
  const date = new Date(y, m - 1, d);
  const base = `${y !== now.getFullYear() ? `${y}年` : ""}${m}月${d}日 周${WEEKDAYS[date.getDay()]}`;
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const diff = Math.round((today.getTime() - date.getTime()) / 86_400_000);
  if (diff === 0) return `今天 · ${base}`;
  if (diff === 1) return `昨天 · ${base}`;
  return base;
}

const query = computed(() => {
  void refresh.value;
  return criteria(mode.value, provider.value, range.value);
});

const providerOptions = computed(() => {
  const names = new Set(providers.value);
  if (provider.value) names.add(provider.value);
  names.delete("");
  return [{ value: "", label: copy.value.all }, ...Array.from(names, (value) => ({ value, label: value }))];
});

const errorText = computed(() => {
  if (errorKind.value === "busy") return copy.value.busyFailure;
  if (errorKind.value === "disabled") return copy.value.disabledFailure;
  return copy.value.failure;
});

const callEntries = computed(() => {
  const items = records.value?.items ?? [];
  const c = copy.value;
  let lastDay = "";
  return items.map((row) => {
    const at = row.time ? new Date(row.time) : null;
    const known = at && Number.isFinite(at.getTime()) ? at : null;
    const rawDay = known ? iso(known) : c.unknown;
    const time = known ? [known.getHours(), known.getMinutes(), known.getSeconds()].map(pad).join(":") : "—";
    const first = rawDay !== lastDay;
    lastDay = rawDay;
    const exact = row.first_token_ms != null && row.gen_ms != null;
    const durText = exact ? seconds(row.gen_ms).replace(" s", "s") : row.estimated && row.est_ms != null ? `≈${seconds(row.est_ms).replace(" s", "s")}` : "—";
    const cacheRate = row.prompt > 0 && row.cached > 0 ? `${Math.round((100 * row.cached) / row.prompt)}%` : "";
    const generic = Boolean(row.account_hint) && ["默认凭据", "默认账号", "默认"].includes(row.account);
    const speedText = row.speed == null ? "—" : (row.estimated ? "≈" : "") + speed(row.speed).replace(" t/s", "");
    const speedTip = row.estimated
      ? c.estimate
      : row.speed != null
        ? c.explain(count(row.completion))
        : exact ? c.noSpeed : c.unavailable;
    return {
      row,
      dayTitle: known ? dayLabel(rawDay) : rawDay,
      time,
      first,
      exact,
      durText,
      cacheRate,
      showLabel: Boolean(row.account) && !generic,
      speedText,
      speedTip,
    };
  });
});

async function load() {
  controller?.abort();
  const run = ++seq;
  const filters = query.value;
  loading.value = Boolean(filters);
  errorKind.value = null;
  records.value = undefined;
  stats.value = undefined;
  if (!filters) return;
  const next = (controller = new AbortController());
  try {
    if (active.value === "stats") {
      const data = await props.host.stats(filters, next.signal);
      if (seq !== run || next.signal.aborted) return;
      stats.value = data;
      providers.value = data.providers ?? [];
    } else {
      const result = await props.host.records({ ...filters, page: page.value, page_size: 20 }, next.signal);
      if (seq !== run || next.signal.aborted) return;
      if (result.pages > 0 && page.value > result.pages) {
        page.value = result.pages;
        return;
      }
      records.value = result;
    }
  } catch (err) {
    if (seq === run && !next.signal.aborted) {
      errorKind.value = classifyUsageError(err);
    }
  } finally {
    if (seq === run) loading.value = false;
  }
}

watch([query, page, active], load, { immediate: true });
onBeforeUnmount(() => {
  seq++;
  controller?.abort();
});

function gotoPage(n: number) {
  page.value = n;
  view.value?.scrollIntoView({ block: "start", behavior: minimalMotion() ? "instant" : "smooth" });
}
function applyDates(value:RangeMode,dates:[number,number]|null) {
  // 同一轮批量提交起止和分页；中途选起点、跨月、取消均不触发数据请求。
  range.value=dates;mode.value=value;page.value=1;
}
function selectProvider(value: string) { page.value = 1; provider.value = value; }
function resetFilters() {
  page.value = 1;
  provider.value = "";
  range.value = null;
  mode.value = "today";
  void nextTick(() => view.value?.querySelector<HTMLButtonElement>('.ua-actions [aria-selected="true"]')?.focus({ preventScroll: true }));
}
</script>

<template>
  <div ref="view" class="wb-usage" :aria-busy="loading">
    <div class="ua-actions">
      <GeneralChoice :label="copy.view" size="md" :values="copy.tabs" :current="active"
        :icons="{stats:'M4 4v15h16M8 15v-4m4 4V7m4 8V9',records:'M7 6h13M7 12h13M7 18h13M3 6h.1M3 12h.1M3 18h.1'}"
        :counts="{records:count(stats?.total.calls??records?.total??0)}" @change="active=$event"/>
      <div class="ua-selector ua-range-anchor">
        <UsageRangePicker :mode="mode" :range="range" :en="english" :disabled="loading" @apply="applyDates"/>
      </div>

      <div class="ua-selector">

        <NSelect class="ua-provider" size="small" :value="provider" :options="providerOptions" :disabled="loading" :aria-label="copy.provider" @update:value="selectProvider" />
      </div>

      <div class="ua-filters-end">
        <NButton v-if="mode !== 'today' || provider !== ''" size="small" quaternary attr-type="button" class="ua-reset" @click="resetFilters">
          {{ english ? "Clear filters" : "重置筛选" }}
        </NButton>
        <NButton size="small" :loading="loading" :aria-label="copy.refresh" :aria-busy="loading" @click="refresh++"><SettingIcon name="reload"/>{{ copy.refresh }}</NButton>
      </div>
    </div>



    <p v-if="!query" role="status">{{ copy.choose }}</p>

    <div v-if="errorKind" class="up-err-bar" role="alert" :data-usage-error="errorKind">
      <span>{{ errorText }}</span>
      <NButton size="small" @click="refresh++">{{ copy.retry }}</NButton>
    </div>

    <template v-if="loading && active === 'stats'">
      <NSkeleton :height="140" style="border-radius: var(--r-lg)" />
    </template>

    <UsageOverview v-if="stats" :stats="stats" :en="english" />

    <!-- 10 列分组表头调用记录卡片 -->
    <section v-if="active === 'records' && (records || loading)" class="up-rec-card" :aria-label="copy.records">
      <header class="up-rec-head">
        <div>
          <h3>{{ copy.records }}</h3>
          <small>{{ records ? `按时间倒序 · 共 ${count(records.total)} 条 · 每页 20 条` : "读取中…" }}</small>
        </div>
        <div v-if="records" class="up-rec-stats">
          <span>平均首字 <strong>{{ seconds(records.summary?.avg_first_token_ms) }}</strong></span>
          <span>平均速度 <strong>{{ speed(records.summary?.avg_speed) }}</strong></span>
          <small>{{ copy.measured(records.summary?.speed_calls ?? 0) }}</small>
        </div>
      </header>

      <div v-if="loading" class="up-rec-scroll">
        <div v-for="k in 10" :key="k" class="up-rec-skel"><NSkeleton text :repeat="1" /></div>
      </div>

      <div v-else-if="callEntries.length" class="up-rec-scroll">
        <table class="up-rec-table" :aria-label="copy.records">
          <colgroup>
            <col style="width:9%"><col style="width:11%"><col style="width:11%"><col style="width:17%">
            <col style="width:9%"><col style="width:9%"><col style="width:8%">
            <col style="width:8%"><col style="width:9%"><col style="width:9%">
          </colgroup>
          <thead>
            <tr class="up-rec-groups">
              <th colspan="4"></th>
              <th colspan="3" class="g-mid">Token</th>
              <th colspan="3" class="g-mid">性能</th>
            </tr>
            <tr>
              <th scope="col">时间</th>
              <th scope="col">供应商</th>
              <th scope="col">账户 / Key</th>
              <th scope="col">模型</th>
              <th scope="col" class="num">输入</th>
              <th scope="col" class="num">缓存</th>
              <th scope="col" class="num">输出</th>
              <th scope="col" class="num">首字</th>
              <th scope="col" class="num">耗时</th>
              <th scope="col" class="num">速度</th>
            </tr>
          </thead>
          <tbody>
            <template v-for="entry in callEntries" :key="entry.row.id">
              <tr v-if="entry.first" class="up-day-row"><th colspan="10">{{ entry.dayTitle }}</th></tr>
              <tr>
                <td class="mono">{{ entry.time }}</td>
                <td class="ell">{{ entry.row.provider || "—" }}</td>
                <td class="ell">
                  <span v-if="entry.showLabel">{{ entry.row.account }}</span>
                  <small v-if="entry.row.account_hint" class="mono muted"> {{ entry.row.account_hint }}</small>
                  <span v-if="!entry.showLabel && !entry.row.account_hint">—</span>
                </td>
                <td class="ell"><strong>{{ entry.row.model }}</strong></td>
                <td class="num">{{ count(entry.row.prompt) }}</td>
                <td class="num">
                  {{ count(entry.row.cached) }}
                  <small v-if="entry.cacheRate" class="rate">{{ entry.cacheRate }}</small>
                </td>
                <td class="num">
                  <NTooltip v-if="entry.row.reasoning > 0" :delay="220">
                    <template #trigger><span class="dotted">{{ count(entry.row.completion) }}</span></template>
                    其中思考 {{ count(entry.row.reasoning) }} token
                  </NTooltip>
                  <span v-else>{{ count(entry.row.completion) }}</span>
                </td>
                <td class="num">{{ entry.exact ? seconds(entry.row.first_token_ms).replace(" s", "s") : "—" }}</td>
                <td class="num">{{ entry.durText }}</td>
                <td class="num">
                  <NTooltip :delay="220">
                    <template #trigger><span class="dotted" tabindex="0">{{ entry.speedText }}</span></template>
                    {{ entry.speedTip }}
                  </NTooltip>
                </td>
              </tr>
            </template>
          </tbody>
        </table>
      </div>

      <PrintGuide v-else-if="records" kind="usage" :label="copy.emptyCalls" :detail="copy.filters" status />

      <NPagination v-if="records && records.pages > 1" :page="page" :page-count="records.pages" :page-slot="7" size="small" @update:page="gotoPage" />
    </section>
  </div>
</template>

<style scoped>
.up-tab-count {
  margin-left: 4px; padding: 0 5px; border-radius: 999px; font-size: 11px;
  background: var(--print-wash); color: var(--text-2); font-variant-numeric: tabular-nums;
}
.up-err-bar {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 14px; border-radius: var(--r-md);
  background: color-mix(in oklab, var(--error) 8%, var(--bg-panel)); color: var(--error);
}
.up-rec-card {
  display: grid; gap: 12px; padding: 16px 0; border-radius: var(--r-lg);
  background: var(--bg-panel); border: 1px solid var(--print-rule); min-width: 0; overflow: hidden;
}
.up-rec-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding-inline: 16px; }
.up-rec-head h3 { margin: 0; font-size: 14px; font-weight: 600; color: var(--text-1); }
.up-rec-head small { color: var(--text-3); font-size: 12px; }
.up-rec-stats { display: flex; align-items: center; gap: 14px; flex-wrap: wrap; font-size: 12.5px; color: var(--text-2); }
.up-rec-stats strong { color: var(--text-1); font-variant-numeric: tabular-nums; }
.up-rec-scroll { overflow-x: auto; min-width: 0; }
.up-rec-skel { padding: 8px 16px; border-bottom: 1px solid var(--print-rule); }
.wb-usage .up-rec-table { table-layout:fixed; display:table; width: 100%; border-collapse: collapse; font-size: 12.5px; min-width: 760px; }
.wb-usage .up-rec-table tr{display:table-row;}
.wb-usage .up-rec-table :is(td,th){display:table-cell;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
.wb-usage .up-rec-table thead{display:table-header-group;}
.wb-usage .up-rec-table tbody{display:table-row-group;}
.up-rec-groups th { font-size: 11px; font-weight: 600; color: var(--text-3); padding: 4px 6px; border-bottom: 1px solid var(--print-rule); }
.up-rec-groups .g-mid { text-align: center; }
.up-rec-table th, .up-rec-table td { padding: 7px 6px; border-bottom: 1px solid var(--print-rule); text-align: left; }
.up-rec-table th:first-child, .up-rec-table td:first-child { padding-left: 16px; }
.up-rec-table th:last-child, .up-rec-table td:last-child { padding-right: 16px; }
.up-rec-table .num { text-align: right; font-variant-numeric: tabular-nums; }
.up-day-row th {
  position: sticky; top: 0; background: var(--bg-panel); font-weight: 600; color: var(--accent);
  font-size: 12px; padding: 10px 6px 6px;
}
.mono { font-family: ui-monospace, monospace; font-size: 11.5px; }
.muted { color: var(--text-3); }
.ell { max-width: 160px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.rate { margin-left: 4px; color: var(--text-3); font-size: 11px; }
.dotted { border-bottom: 1px dotted var(--border); cursor: help; }
.ui-segmented {
  display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--r-md);
  background: var(--print-surface); border: 1px solid var(--print-rule);
}
.ui-segmented button {
  height: 28px; padding: 0 10px; border: none; border-radius: var(--r-md);
  background: transparent; color: var(--text-2); font-size: 12.5px; cursor: pointer;
  display: inline-flex; align-items: center;
}
.ui-segmented button.is-active { background: var(--color-card); color: var(--text-1); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }

/* 与旧账单工具条一样，视图贴左，时间、供应商、刷新在右侧紧邻。 */
@container preferences (min-width:700px) {
  .wb-usage .ua-actions {display:flex;justify-content:flex-start;}
  .wb-usage .ua-actions>.ua-range-anchor {margin-inline-start:auto;}
  .wb-usage .ua-actions .ua-provider {width:clamp(100px,10cqi,145px);}
  .wb-usage .ua-filters-end {margin:0;}
  .wb-usage .ua-filters-end>.n-button:last-child {min-width:80px;}
}
</style>
