<script setup lang="ts">
import GeneralChoice from "./GeneralChoice.vue";
/** 使用统计概览（1:1 复刻 UsageKpis + UsageTrendChart + UsageDonutChart + UsageModelTable + UsageHeatmap）。 */
import { computed, ref } from "vue";
import { NPagination, NTooltip } from "naive-ui";
import { calendar, trend, type Stats } from "../../core/usage";
import { peakValue } from "../../core/usageCurve";
import PrintGuide from "../../design/PrintGuide.vue";
import { usageCopy } from "../../plugins/usageCopy";
import { count, percent, seconds, speed } from "../../plugins/usageGraph";
import UsageTrendChart, { type TrendSeries } from "./UsageTrendChart.vue";

const props = defineProps<{ stats: Stats; en?: boolean }>();
const copy = computed(() => usageCopy(Boolean(props.en)));

const CHART_COLORS = [
  "#3b82f6", "#22c55e", "#a855f7", "#f59e0b", "#ef4444",
  "#06b6d4", "#84cc16", "#f97316", "#8b5cf6", "#ec4899",
];
const modelColor = (i: number) => CHART_COLORS[i % CHART_COLORS.length];
const fmtTokens = (n: number) =>
  n >= 1_000_000_000 ? `${(n / 1_000_000_000).toFixed(2)}B`
    : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(2)}M`
      : n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n);
const monthDay = (iso: string | null) => {
  if (!iso) return "";
  const [, m, d] = iso.split("-").map(Number);
  return `${m}月${d}日`;
};

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];
const dayTick = (iso: string) => { const [, m, d] = iso.split("-").map(Number); return `${m}/${d}`; };
const dayTip = (iso: string) => {
  const [y, m, d] = iso.split("-").map(Number);
  return `${m}月${d}日 周${WEEKDAYS[new Date(y, m - 1, d).getDay()]}`;
};
const hourTick = (h: string) => `${h}时`;
const hourTip = (h: string) => `${h.padStart(2, "0")}:00 – ${String(Number(h) + 1).padStart(2, "0")}:00`;

const chart = computed(() => trend(props.stats, undefined, copy.value.group));
const rangeDays = computed(() => Math.max(1, chart.value.hourly ? 1 : chart.value.keys.length));
const peakDate = computed(() =>
  props.stats.daily_all.reduce<{ date: string | null; tokens: number }>(
    (best, d) => (d.tokens > best.tokens ? { date: d.date, tokens: d.tokens } : best),
    { date: null, tokens: 0 },
  ).date,
);

function sparkPaths(values?: number[]) {
  if (!values || values.length < 2) return null;
  const W = 88, H = 30, PAD = 2;
  const max = Math.max(1, ...values);
  const x = (i: number) => PAD + (i / (values.length - 1)) * (W - PAD * 2);
  const y = (v: number) => H - PAD - (v / max) * (H - PAD * 2);
  const line = values.map((v, i) => `${i === 0 ? "M" : "L"} ${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  return { line, area: `${line} L ${x(values.length - 1).toFixed(1)},${H} L ${x(0).toFixed(1)},${H} Z` };
}

const metricCards = computed(() => {
  const d = chart.value;
  const t = props.stats.total;
  const perf = props.stats.perf;
  const scope = d.today ? "今日" : "区间";
  const cacheRate = t.prompt ? percent(t.cached, t.prompt) : "0%";
  const noTiming = !perf || perf.avg_first_token_ms == null;
  const noSpeed = !perf || perf.avg_speed == null;
  return [
    {
      key: "tokens", tone: "blue", icon: "db", label: `${scope} Token`,
      value: fmtTokens(t.total), unit: "", exact: count(t.total),
      foot: `输入 ${fmtTokens(t.prompt)}（缓存命中 ${cacheRate}）· 输出 ${fmtTokens(t.completion)}`,
      spark: sparkPaths(d.tokenSpark),
    },
    {
      key: "calls", tone: "green", icon: "hash", label: `${scope}调用`,
      value: count(t.calls), unit: "",
      foot: `每次约 ${fmtTokens(t.calls ? Math.round(t.total / t.calls) : 0)} token`,
      spark: sparkPaths(d.callSpark),
    },
    {
      key: "peak", tone: "amber", icon: "zap", label: "历史单日峰值",
      value: fmtTokens(props.stats.peak_tokens ?? 0), unit: "", exact: count(props.stats.peak_tokens ?? 0),
      foot: rangeDays.value > 1
        ? `区间日均 ${fmtTokens(Math.round(t.total / rangeDays.value))}${peakDate.value ? ` · 峰值在 ${monthDay(peakDate.value)}` : ""}`
        : peakDate.value ? `出现在 ${monthDay(peakDate.value)}` : "还没有用量",
      spark: null,
    },
    {
      key: "streak", tone: "violet", icon: "cal", label: "连续使用",
      value: String(props.stats.streak_current ?? 0), unit: " 天",
      foot: `最长 ${props.stats.streak_longest ?? 0} 天`,
      spark: null,
    },
    {
      key: "first", tone: "sky", icon: "clock", label: "平均首字",
      value: noTiming ? "—" : seconds(perf!.avg_first_token_ms).replace(" s", "s"), unit: "",
      foot: noTiming ? "这个范围内的调用没有首字计时" : "请求发出到第一个字出现",
      spark: null,
    },
    {
      key: "speed", tone: "rose", icon: "gauge", label: "平均速度",
      value: noSpeed ? "—" : speed(perf!.avg_speed).replace(" t/s", ""), unit: noSpeed ? "" : " token/s",
      foot: noSpeed ? "需要输出不少于 100 token 的实测调用" : `基于 ${count(perf!.speed_calls ?? 0)} 次调用 · 从首字算到结束`,
      spark: null,
    },
  ];
});

// ── 趋势图（复用 UsageTrendChart.vue：单日 24h 柱状，多日折线） ──
const trendSeries = computed<TrendSeries[]>(() => {
  const d = chart.value;
  return d.groups.map((g, i) => {
    const record: Record<string, number> = {};
    d.keys.forEach((k, idx) => { record[k] = g.values[idx] ?? 0; });
    return { display_name: g.label, color: modelColor(i), record };
  });
});
const trendRange = computed(() => {
  const keys = chart.value.keys;
  if (!keys.length) return "";
  if (chart.value.hourly) return `${props.stats.range?.start ?? copy.value.date}${copy.value.local}`;
  return keys[0] === keys.at(-1) ? keys[0] : `${keys[0]} 至 ${keys.at(-1)}`;
});

// ── 环形图 + 模型分布表 ──
const DONUT_SIZE = 200, DONUT_C = 100, DONUT_R = 78, DONUT_STROKE = 22, DONUT_PAD = 0.02;
const hoverSeg = ref<number | null>(null);
const fields = ["display_name", "prompt", "cached", "completion", "calls", "total"] as const;
type Column = typeof fields[number];
const sortColumn = ref<Column>("total");
const sortOrder = ref(-1);
const modelPage = ref(1);

const sortedModels = computed(() => {
  const col = sortColumn.value;
  return [...props.stats.by_model].sort((a, b) => sortOrder.value * (col === "display_name"
    ? a.display_name.localeCompare(b.display_name)
    : a[col] - b[col]));
});
const pagedModels = computed(() => sortedModels.value.slice((modelPage.value - 1) * 20, modelPage.value * 20));
const modelColorMap = computed(() => {
  const m = new Map<string, string>();
  props.stats.by_model.forEach((row, i) => m.set(row.key, modelColor(i)));
  return m;
});

function sortModels(key: Column) {
  sortOrder.value = sortColumn.value === key ? -sortOrder.value : key === "display_name" ? 1 : -1;
  sortColumn.value = key;
  modelPage.value = 1;
}

function arcPath(a0: number, a1: number, r: number): string {
  const large = a1 - a0 > Math.PI ? 1 : 0;
  return `M ${DONUT_C + r * Math.cos(a0)},${DONUT_C + r * Math.sin(a0)} A ${r},${r} 0 ${large} 1 ${DONUT_C + r * Math.cos(a1)},${DONUT_C + r * Math.sin(a1)}`;
}

const donutSegments = computed(() => {
  const list = props.stats.by_model;
  const top = list.slice(0, 6).map((g, i) => ({
    label: g.display_name, value: g.total, calls: g.calls, color: modelColor(i),
    pct: props.stats.total.total > 0 ? Math.round((g.total / props.stats.total.total) * 100) : 0,
    children: undefined as Array<{ label: string; value: number; color: string }> | undefined,
  }));
  const more = list.slice(6);
  if (more.length) {
    const val = more.reduce((s, g) => s + g.total, 0);
    top.push({
      label: `其他（${more.length} 个）`, value: val, calls: more.reduce((s, g) => s + g.calls, 0),
      color: modelColor(6),
      pct: props.stats.total.total > 0 ? Math.round((val / props.stats.total.total) * 100) : 0,
      children: more.slice(0, 8).map((g, i) => ({ label: g.display_name, value: g.total, color: modelColor(7 + i) })),
    });
  }
  const sum = Math.max(1, top.reduce((s, x) => s + x.value, 0));
  let angle = -Math.PI / 2;
  return top.map((seg) => {
    const sweep = (seg.value / sum) * Math.PI * 2;
    const a0 = angle + DONUT_PAD, a1 = angle + sweep - DONUT_PAD;
    angle += sweep;
    const mid = (a0 + a1) / 2, tr = DONUT_R + DONUT_STROKE / 2 + 8;
    const tx = DONUT_C + tr * Math.cos(mid), ty = DONUT_C + tr * Math.sin(mid);
    return {
      ...seg,
      d: a1 > a0 ? arcPath(a0, a1, DONUT_R) : "",
      tipStyle: {
        left: `${tx}px`, top: `${ty}px`,
        transform: `translate(${tx > DONUT_SIZE * 0.6 ? "calc(-100% - 12px)" : "12px"}, ${ty < DONUT_SIZE * 0.5 ? "8px" : "calc(-100% - 8px)"})`,
      },
    };
  });
});

// ── 活动热力图（5 档离散色阶 + 月份/星期标签 + 浮层提示） ──
const heatMode = ref<"daily" | "weekly" | "cum">("daily");
const heatCells = computed(() => calendar(props.stats.daily_all, heatMode.value));
const heatPeak = computed(() => peakValue(heatCells.value.map((c) => c.tokens)));
const activeDayCount = computed(() => props.stats.daily_all.filter((d) => d.tokens > 0).length);
const heatWrap = ref<HTMLElement | null>(null);
const heatTip = ref<{ x: number; y: number; title: string; sub: string } | null>(null);

function heatTier(v: number): number {
  if (v <= 0) return 0;
  const r = v / Math.max(1, heatPeak.value);
  return r <= 0.25 ? 1 : r <= 0.5 ? 2 : r <= 0.75 ? 3 : 4;
}
const heatMonths = computed(() => {
  const out: Array<{ col: number; label: string }> = [];
  let last = -1;
  for (const c of heatCells.value) {
    if (c.day !== 0) continue;
    const m = Number(c.date.slice(5, 7));
    if (m !== last && Number.isFinite(m)) {
      out.push({ col: c.week + 1, label: `${m}月` });
      last = m;
    }
  }
  return out;
});
const maxWeek = computed(() => Math.max(1, ...heatCells.value.map((c) => c.week + 1)));
// 旧图末周以无提示的空格补齐；未到日期不是一条零用量记录。
const trailingDays=computed(()=>heatMode.value==="weekly"?0:(7-(heatCells.value.length%7))%7);
function showHeatTip(e: MouseEvent, date: string, tokens: number) {
  const wrap = heatWrap.value, el = e.currentTarget as HTMLElement | null;
  if (!wrap || !el) return;
  const wr = wrap.getBoundingClientRect(), er = el.getBoundingClientRect();
  heatTip.value = {
    x: er.left - wr.left + er.width / 2,
    y: er.top - wr.top,
    title: `${heatMode.value === "weekly" ? "周 " : ""}${date}`,
    sub: `${count(tokens)} token`,
  };
}
</script>

<template>
  <div class="up-main">
    <!-- 3×2 KPI 卡片 -->
    <div class="up-kpis">
      <div v-for="card in metricCards" :key="card.key" class="up-kpi" :class="'tone-' + card.tone">
        <div class="up-kpi-head">
          <span class="up-kpi-ic" aria-hidden="true">
            <svg v-if="card.icon === 'db'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14c0 1.66 4 3 9 3s9-1.34 9-3V5M3 12c0 1.66 4 3 9 3s9-1.34 9-3"/></svg>
            <svg v-else-if="card.icon === 'hash'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 9h16M4 15h16M10 3L8 21M16 3l-2 18"/></svg>
            <svg v-else-if="card.icon === 'zap'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="13 2 3 14 12 14 11 22 21 10 12 10 13 2"/></svg>
            <svg v-else-if="card.icon === 'cal'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/></svg>
            <svg v-else-if="card.icon === 'clock'" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
            <svg v-else width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 14l4-4"/><path d="M3.34 19a10 10 0 1 1 17.32 0"/></svg>
          </span>
          <span class="up-kpi-label">{{ card.label }}</span>
        </div>
        <div class="up-kpi-main">
          <NTooltip v-if="card.exact" :delay="260">
            <template #trigger>
              <div class="up-kpi-value" tabindex="0">{{ card.value }}<small v-if="card.unit">{{ card.unit }}</small></div>
            </template>
            {{ card.exact }} tokens
          </NTooltip>
          <div v-else class="up-kpi-value">{{ card.value }}<small v-if="card.unit">{{ card.unit }}</small></div>
          <svg v-if="card.spark" class="up-spark" viewBox="0 0 88 30" width="88" height="30" aria-hidden="true">
            <path :d="card.spark.area" class="up-spark-area" />
            <path :d="card.spark.line" class="up-spark-line" />
          </svg>
        </div>
        <div class="up-kpi-foot">{{ card.foot }}</div>
      </div>
    </div>

    <div v-if="stats.total.calls === 0" class="ui-card up-empty-card"><PrintGuide kind="usage" :label="en ? copy.noStats : '所选区间还没有用量'" :detail="en ? copy.filters : '换一个时间范围，或发送消息后再来看看'" status /></div>

    <!-- 趋势图卡片 -->
    <section v-else-if="chart.keys.length > 0" class="up-card">
      <header class="up-card-head">
        <span class="up-card-ic" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3v18h18"/><path d="M18 17V9M13 17V5M8 17v-3"/></svg>
        </span>
        <div class="up-card-titles">
          <div class="up-card-title">{{ chart.hourly ? "24 小时分布" : "用量趋势" }}</div>
          <div class="up-card-sub">{{ trendRange }}</div>
        </div>
      </header>
      <UsageTrendChart
        :keys="chart.keys"
        :series="trendSeries"
        :kind="chart.hourly ? 'bar' : 'line'"
        :tick-label="chart.hourly ? hourTick : dayTick"
        :tip-title="chart.hourly ? hourTip : dayTip"
      />
    </section>

    <!-- 环形图 + 模型明细表 -->
    <section v-if="stats.by_model.length > 0" class="up-card">
      <header class="up-card-head">
        <span class="up-card-ic" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21.21 15.89A10 10 0 1 1 8 2.83"/><path d="M22 12A10 10 0 0 0 12 2v10z"/></svg>
        </span>
        <div class="up-card-titles">
          <div class="up-card-title">模型分布</div>
          <div class="up-card-sub">{{ sortedModels.length }} 个模型 · 点击表头排序</div>
        </div>
      </header>

      <div class="up-dist-grid">
        <div class="up-donut-box" @mouseleave="hoverSeg = null">
          <svg :viewBox="`0 0 ${DONUT_SIZE} ${DONUT_SIZE}`" :width="DONUT_SIZE" :height="DONUT_SIZE" role="img" :aria-label="copy.share">
            <circle :cx="DONUT_C" :cy="DONUT_C" :r="DONUT_R" fill="none" stroke="var(--print-surface)" :stroke-width="DONUT_STROKE" />
            <path v-for="(seg, i) in donutSegments" :key="seg.label" v-show="seg.d" :d="seg.d"
              fill="none" :stroke="seg.color" :stroke-width="hoverSeg === i ? DONUT_STROKE + 4 : DONUT_STROKE"
              stroke-linecap="butt" :opacity="hoverSeg === null || hoverSeg === i ? 1 : 0.42"
              style="transition: opacity 150ms ease, stroke-width 150ms ease; cursor: pointer"
              @mouseenter="hoverSeg = i" />
          </svg>
          <div class="up-donut-center">
            <strong>{{ hoverSeg != null ? `${donutSegments[hoverSeg]?.pct ?? 0}%` : fmtTokens(stats.total.total) }}</strong>
            <span>{{ hoverSeg != null ? `${count(donutSegments[hoverSeg]?.calls ?? 0)} 次` : "tokens" }}</span>
          </div>
          <div v-if="hoverSeg != null && donutSegments[hoverSeg]" class="up-donut-tip" :style="donutSegments[hoverSeg].tipStyle">
            <div class="up-tip-title">{{ donutSegments[hoverSeg].label }}</div>
            <div class="up-tip-row"><span>用量</span><strong>{{ fmtTokens(donutSegments[hoverSeg].value) }}</strong></div>
            <div class="up-tip-row"><span>占比</span><strong>{{ donutSegments[hoverSeg].pct }}%</strong></div>
            <div class="up-tip-row"><span>调用</span><strong>{{ count(donutSegments[hoverSeg].calls) }} 次</strong></div>
            <template v-if="donutSegments[hoverSeg].children?.length">
              <div class="up-tip-divider" />
              <div v-for="ch in donutSegments[hoverSeg].children" :key="ch.label" class="up-tip-row">
                <span class="up-tip-sub">{{ ch.label }}</span><strong>{{ fmtTokens(ch.value) }}</strong>
              </div>
            </template>
          </div>
        </div>

        <div class="up-model-table-wrap">
          <table class="up-model-table" :aria-label="copy.distr">
            <thead>
              <tr>
                <th v-for="(field, i) in fields" :key="field" scope="col"
                  :aria-sort="field === sortColumn ? (sortOrder < 0 ? 'descending' : 'ascending') : 'none'">
                  <button type="button" class="up-sort-btn" @click="sortModels(field)">
                    {{ copy.headers[i] }}
                    <span class="up-sort-ind" aria-hidden="true">{{ field === sortColumn ? (sortOrder < 0 ? "↓" : "↑") : "↕" }}</span>
                  </button>
                </th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="model in pagedModels" :key="model.key">
                <td>
                  <div class="up-model-cell">
                    <i class="up-dot" :style="{ background: modelColorMap.get(model.key) || '#94a3b8' }" aria-hidden="true" />
                    <div class="up-model-names">
                      <strong>{{ model.display_name }}</strong>
                      <small>{{ model.provider_name }} · {{ model.model }}</small>
                    </div>
                  </div>
                </td>
                <td class="num">{{ count(model.prompt) }}</td>
                <td class="num">{{ count(model.cached) }}</td>
                <td class="num">
                  {{ count(model.completion) }}
                  <small v-if="model.reasoning" class="up-sub">思考 {{ count(model.reasoning) }}</small>
                </td>
                <td class="num">{{ count(model.calls) }}</td>
                <td class="num">
                  <div class="up-share-cell">
                    <strong>{{ count(model.total) }}</strong>
                    <div class="up-share-bar">
                      <i :style="{ width: `${Math.min(100, (model.total / Math.max(1, stats.total.total)) * 100)}%`, background: modelColorMap.get(model.key) || 'var(--accent)' }" />
                    </div>
                    <small>{{ percent(model.total, stats.total.total) }}</small>
                  </div>
                </td>
              </tr>
            </tbody>
          </table>
          <NPagination v-if="sortedModels.length > 20" size="small" :page="modelPage" :item-count="sortedModels.length"
            :page-size="20" :page-slot="5" @update:page="(n: number) => { modelPage = n; }" />
        </div>
      </div>
    </section>

    <!-- 全历史热力图 -->
    <section ref="heatWrap" class="up-card up-hm-card" @mouseleave="heatTip = null">
      <header class="up-card-head">
        <span class="up-card-ic" aria-hidden="true">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="3" y="3" width="7" height="7"/><rect x="14" y="3" width="7" height="7"/><rect x="14" y="14" width="7" height="7"/><rect x="3" y="14" width="7" height="7"/></svg>
        </span>
        <div class="up-card-titles">
          <div class="up-card-title">Token 活动</div>
          <div class="up-card-sub">近 12 个月 · 活跃 {{ activeDayCount }} 天 · 不随时间范围变化</div>
        </div>
        <GeneralChoice :label="copy.heatMode" :values="copy.levels" :current="heatMode" @change="v=>{heatMode=v;heatTip=null}"/>
      </header>

      <div class="up-hm-body" :class="{weekly:heatMode==='weekly'}">
        <div v-if="heatMode !== 'weekly'" class="up-hm-weekdays" aria-hidden="true">
          <span v-for="w in WEEKDAYS" :key="w">{{ w }}</span>
        </div>
        <div class="up-hm-main">
          <div class="up-hm-months">
            <span v-for="m in heatMonths" :key="m.col + m.label" :style="{left:`min(${(m.col-1)*100/maxWeek}%, calc(100% - 2.5em))`}">{{ m.label }}</span>
          </div>
          <div class="up-hm-grid" :style="{ gridTemplateColumns: `repeat(${maxWeek}, minmax(0, 1fr))` }"
            role="img" :aria-label="copy.pastYear">
            <i v-for="c in heatCells" :key="c.date"
              class="up-hm-cell" :class="'t-' + heatTier(c.tokens)"
              :style="{ gridColumn: c.week + 1, gridRow: heatMode === 'weekly' ? 1 : c.day + 1 }"
              @mouseenter="showHeatTip($event, c.date, c.tokens)" />
            <i v-for="n in trailingDays" :key="'padding-'+n" class="up-hm-cell t-0" aria-hidden="true"
              :style="{gridColumn:maxWeek,gridRow:7-trailingDays+n}" @mouseenter="heatTip=null"/>
          </div>
        </div>
      </div>

      <div class="up-hm-legend">
        <span>少</span>
        <i v-for="t in [0, 1, 2, 3, 4]" :key="t" class="up-hm-cell" :class="'t-' + t" />
        <span>多</span>
      </div>

      <div v-if="heatTip" class="up-hm-tip" :style="{ left: `${heatTip.x}px`, top: `${heatTip.y - 6}px` }">
        <strong>{{ heatTip.title }}</strong>
        <span>{{ heatTip.sub }}</span>
      </div>
    </section>
  </div>
</template>

<style scoped>
.up-main { display: grid; gap: 14px; }
.up-kpis { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 10px; }
.up-kpi {
  display: grid; gap: 8px; padding: 14px 16px; border-radius: var(--r-lg);
  background: var(--bg-panel); border: 1px solid var(--print-rule); min-width: 0;
}
.up-kpi-head { display: flex; align-items: center; gap: 8px; }
.up-kpi-ic { display: inline-grid; place-items: center; width: 28px; height: 28px; border-radius: var(--r-md); flex: none; }
.tone-blue .up-kpi-ic { background: color-mix(in oklab, #3b82f6 14%, transparent); color: #3b82f6; }
.tone-green .up-kpi-ic { background: color-mix(in oklab, #22c55e 14%, transparent); color: #16a34a; }
.tone-amber .up-kpi-ic { background: color-mix(in oklab, #f59e0b 16%, transparent); color: #d97706; }
.tone-violet .up-kpi-ic { background: color-mix(in oklab, #8b5cf6 14%, transparent); color: #7c3aed; }
.tone-sky .up-kpi-ic { background: color-mix(in oklab, #0ea5e9 14%, transparent); color: #0284c7; }
.tone-rose .up-kpi-ic { background: color-mix(in oklab, #f43f5e 14%, transparent); color: #e11d48; }
.up-kpi-label { font-size: 12.5px; color: var(--text-2); font-weight: 500; }
.up-kpi-main { display: flex; align-items: flex-end; justify-content: space-between; gap: 8px; min-width: 0; }
.up-kpi-value { display: inline-flex; align-items: baseline; white-space: nowrap; gap: 2px; font-size: 24px; font-weight: 700; line-height: 1.15; color: var(--text-1); font-variant-numeric: tabular-nums; }
.up-kpi-value small { font-size: 12.5px; font-weight: 500; color: var(--text-2); margin-left: 2px; white-space: nowrap; }
.up-spark { flex: none; }
.up-spark-area { fill: color-mix(in oklab, var(--accent) 14%, transparent); }
.tone-green .up-spark-area { fill: color-mix(in oklab, #22c55e 14%, transparent); }
.up-spark-line { fill: none; stroke: var(--accent); stroke-width: 1.6; stroke-linejoin: round; stroke-linecap: round; }
.tone-green .up-spark-line { stroke: #16a34a; }
.up-kpi-foot { font-size: 11.5px; color: var(--text-3); line-height: 1.45; }

.up-card {
  position: relative; display: grid; gap: 14px; padding: 16px 18px;
  border-radius: var(--r-lg); background: var(--bg-panel); border: 1px solid var(--print-rule); min-width: 0;
}
/* plan-fix24-8：重置全局 usage.css 的 .up-card-head 额外内距，统一图标徽章与单行标题副标题对齐。 */
.up-card-head {
  display: flex; align-items: center; gap: 10px; padding: 0; color: var(--text-2);
  flex-wrap: wrap; min-width: 0;
}
.up-card-ic {
  display: inline-grid; place-items: center; width: 28px; height: 28px; flex: none;
  border-radius: var(--r-md); background: var(--print-surface); color: var(--text-2);
}
.up-card-ic svg { display: block; flex: none; }
.up-card-titles {
  display: flex; align-items: baseline; flex-wrap: wrap; gap: 4px 10px;
  flex: 1 1 200px; min-width: 0; margin-right: auto;
}
.up-card-title { font-size: 13.5px; font-weight: 600; line-height: 1.4; color: var(--text-1); white-space: nowrap; }
.up-card-sub { font-size: 11.5px; line-height: 1.4; color: var(--text-3); white-space: nowrap; }

.up-dist-grid { display: grid; grid-template-columns: 208px minmax(0, 1fr); gap: 18px; align-items: start; }
.up-donut-box { position: relative; width: 200px; height: 200px; justify-self: center; }
.up-donut-center {
  position: absolute; inset: 0; display: grid; place-content: center; text-align: center; pointer-events: none;
}
.up-donut-center strong { font-size: 20px; font-weight: 700; color: var(--text-1); font-variant-numeric: tabular-nums; }
.up-donut-center span { font-size: 11.5px; color: var(--text-3); }
.up-donut-tip {
  position: absolute; z-index: 10; min-width: 140px; padding: 8px 10px; border-radius: var(--r-md);
  background: var(--bg-elevated, var(--bg-panel)); border: 1px solid var(--border);
  box-shadow: 0 8px 20px rgba(0, 0, 0, 0.14); font-size: 11.5px; pointer-events: none;
}
.up-tip-divider { border-top: 1px solid var(--border); margin: 4px 0; }
.up-tip-sub { max-width: 110px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-2); }
.up-tip-title { font-weight: 600; color: var(--text-1); margin-bottom: 4px; overflow-wrap: anywhere; }
.up-tip-row { display: flex; justify-content: space-between; gap: 10px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.up-model-table-wrap { min-width: 0; overflow-x: auto; display: grid; gap: 10px; }
.up-model-table { width: 100%; border-collapse: collapse; font-size: 12.5px; }
.up-model-table th, .up-model-table td { padding: 8px 6px; border-bottom: 1px solid var(--print-rule); text-align: left; }
.up-model-table td.num, .up-model-table th:not(:first-child) { text-align: right; font-variant-numeric: tabular-nums; }
.up-sort-btn { border: none; background: transparent; color: var(--text-2); font: inherit; font-size: 11.5px; cursor: pointer; display: inline-flex; align-items: center; gap: 3px; padding: 0; }
.up-sort-ind { opacity: 0.65; }
.up-model-cell { display: flex; align-items: center; gap: 8px; min-width: 0; }
.up-dot { width: 8px; height: 8px; border-radius: 999px; flex: none; }
.up-model-names { display: grid; min-width: 0; }
.up-model-names strong { color: var(--text-1); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.up-model-names small, .up-sub { color: var(--text-3); font-size: 11px; display: block; }
.up-share-cell { display: grid; justify-items: end; gap: 3px; }
.up-share-bar { width: 64px; height: 4px; border-radius: 999px; background: var(--print-surface); overflow: hidden; }
.up-share-bar i { display: block; height: 100%; border-radius: 999px; }

.up-hm-card { position: relative; }
.up-hm-body { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 8px; align-items: start; overflow-x: auto; }
.up-hm-weekdays { display: grid; grid-template-rows: repeat(7, 1fr); gap: 3px; padding-top: 20px; font-size: 10px; color: var(--text-3); text-align: right; }
.up-hm-main { display: grid; gap: 4px; min-width: 480px; }
.up-hm-months { display: grid; font-size: 10.5px; color: var(--text-3); min-height: 15px; }
.up-hm-grid { display: grid; grid-auto-rows: 1fr; gap: 3px; }
.up-hm-cell { display: block; aspect-ratio: 1; border-radius: 3px; background: var(--print-surface); }
.up-hm-cell.t-1 { background: color-mix(in oklab, var(--accent) 28%, var(--bg-panel)); }
.up-hm-cell.t-2 { background: color-mix(in oklab, var(--accent) 50%, var(--bg-panel)); }
.up-hm-cell.t-3 { background: color-mix(in oklab, var(--accent) 74%, var(--bg-panel)); }
.up-hm-cell.t-4 { background: var(--accent); }
.up-hm-legend { display: flex; align-items: center; justify-content: flex-end; gap: 4px; font-size: 11px; color: var(--text-3); }
.up-hm-legend .up-hm-cell { width: 10px; height: 10px; }
.up-hm-tip {
  position: absolute; z-index: 12; transform: translate(-50%, -100%);
  padding: 5px 8px; border-radius: var(--r-md); pointer-events: none;
  background: var(--bg-elevated, var(--bg-panel)); border: 1px solid var(--border);
  box-shadow: 0 6px 16px rgba(0, 0, 0, 0.14); font-size: 11.5px; display: grid; gap: 1px; white-space: nowrap;
}
.up-hm-tip strong { color: var(--text-1); }
.up-hm-tip span { color: var(--text-2); font-variant-numeric: tabular-nums; }

.ui-segmented {
  display: inline-flex; gap: 2px; padding: 2px; border-radius: var(--r-md);
  background: var(--print-surface); border: 1px solid var(--print-rule);
}
.ui-segmented button {
  height: 26px; padding: 0 10px; border: none; border-radius: var(--r-md);
  background: transparent; color: var(--text-2); font-size: 12px; cursor: pointer;
}
.ui-segmented button.is-active { background: var(--color-card); color: var(--text-1); font-weight: 600; box-shadow: 0 1px 2px rgba(0, 0, 0, 0.08); }

@media (max-width: 820px) {
  .up-kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  .up-dist-grid { grid-template-columns: minmax(0, 1fr); }
}

/* 日、周和累计共用的是同一条53周年轴；周视图没有星期列，不应坍缩。 */
.up-card.up-hm-card {padding:14px 18px 16px;gap:8px;background:var(--bg-elevated);border-color:var(--border);}
.up-hm-card .up-card-head {gap:8px;padding:0;}
.up-hm-card .up-card-titles {display:flex;align-items:baseline;flex-wrap:wrap;gap:8px;}
.up-hm-card .up-hm-body {display:flex;gap:6px;overflow:visible;}
.up-hm-card .up-hm-main {flex:1;min-width:0;gap:0;}
.up-hm-card .up-hm-weekdays {width:10px;align-self:stretch;padding-top:16px;text-align:center;gap:2px;}
.up-hm-weekdays span {display:grid;place-items:center;font-size:9px;line-height:1;}
.up-hm-card .up-hm-months {position:relative;display:block;height:16px;}
.up-hm-months span {position:absolute;top:0;white-space:nowrap;font-size:10px;line-height:16px;}
.up-hm-card .up-hm-grid {gap:2px;}
.up-hm-card .up-hm-cell {border-radius:2px;}
.up-hm-card .t-0 {background:var(--bg-hover);}
.up-hm-card .t-1 {background:rgba(34,197,94,.25);}
.up-hm-card .t-2 {background:rgba(34,197,94,.5);}
.up-hm-card .t-3 {background:rgba(34,197,94,.78);}
.up-hm-card .t-4 {background:rgb(21,128,61);}
@container preferences (max-width:640px){.up-hm-months span:nth-child(even){display:none;}}
</style>
