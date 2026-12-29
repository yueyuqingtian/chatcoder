<script setup lang="ts">
/** Antigravity 账号与三池 5h/7d SVG 环形仪表盘（1:1 复刻 client/src/components/settings/AntigravityQuotaSection.tsx）。 */
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton, NCollapseTransition, NDropdown, NInput, NModal, NTooltip, type DropdownOption } from "naive-ui";
import type { AntigravityQuotaOut, ProviderOut } from "../../../../client/src/api/client";
import { antigravity, readLogin, type ImportData, type Session } from "../../adapters/antigravity";
import { readableError } from "../../core/errorMessage";
import ProviderAccountCard from "./ProviderAccountCard.vue";

const p = defineProps<{ provider: ProviderOut; browser: boolean; disabled: boolean; complete: (text: string) => void }>();
const id = p.provider.id;
const session = shallowRef<Session>();
const busy = ref(false), message = ref(""), failed = ref(false), nonce = ref(""), confirm = ref(false);
const input = shallowRef<HTMLInputElement>(), expires = ref(""), quota = shallowRef<AntigravityQuotaOut>();
const quotaLoading = ref(false), quotaError = ref("");
const modelsOpen = ref(false), poolFilter = ref("all"), modelQuery = ref("");
const nowMs = ref(Date.now());
let draft: ImportData | undefined;
let fetchedAt = 0;

const locked = computed(() => p.disabled || busy.value);
const account = computed(() => session.value?.account);
const controller = new AbortController();
let epoch = 0, timer = 0, until = 0, tickTimer = 0;

const RING_SIZE = 64, RING_STROKE = 5.5, RING_R = (RING_SIZE - RING_STROKE) / 2, RING_C = 2 * Math.PI * RING_R;

function remainTone(v: number | null | undefined) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "unknown";
  const n = Number(v);
  if (n < 5) return "danger";
  return n < 20 ? "warn" : "normal";
}
function ringColor(tone: string) {
  if (tone === "danger") return "var(--error, #ef4444)";
  if (tone === "warn") return "var(--warning, #f59e0b)";
  if (tone === "unknown") return "var(--border-strong, var(--border))";
  return "var(--accent, #3b82f6)";
}
function fmtPct(v: number | null | undefined) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "--";
  const c = Math.min(100, Math.max(0, Number(v)));
  return Number.isInteger(c) ? `${c}%` : `${c.toFixed(1)}%`;
}
function fmtCountdown(iso: string | null | undefined) {
  if (!iso) return "";
  const target = new Date(iso).getTime();
  if (Number.isNaN(target)) return "";
  const diff = target - nowMs.value;
  if (diff <= 0) return "即将重置";
  const mins = Math.ceil(diff / 60_000);
  if (mins < 60) return `${mins} 分钟后`;
  const h = Math.floor(mins / 60), m = mins % 60;
  if (h < 24) return m > 0 ? `${h}小时${m}分后` : `${h}小时后`;
  const d = Math.floor(h / 24), rh = h % 24;
  return rh > 0 ? `${d}天${rh}小时后` : `${d}天后`;
}
function fmtReset(iso: string | null | undefined) {
  if (!iso) return "";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}
function dashOffset(pct: number | null | undefined) {
  if (pct === null || pct === undefined || !Number.isFinite(Number(pct))) return RING_C;
  return RING_C * (1 - Math.min(100, Math.max(0, Number(pct))) / 100);
}
function normWin(name?: string, kind?: string) {
  const k = (kind || "").toLowerCase(), raw = (name || "").trim(), low = raw.toLowerCase();
  if (k === "5h" || low.includes("5 小时") || low.includes("five hour") || low.includes("5-hour") || low === "5h")
    return { label: "5 小时", full: "5 小时限额", order: 5 * 3600 };
  if (k === "weekly" || low.includes("7 天") || low.includes("weekly"))
    return { label: "7 天", full: "7 天周限额", order: 7 * 24 * 3600 };
  return { label: raw.replace(/\s+Limit(\s+Remaining)?$/i, "").trim() || "额度窗口", full: raw || "额度窗口", order: 9999999 };
}

function forget() { draft = undefined; expires.value = ""; }
function live(n: number) { return !controller.signal.aborted && p.provider.id === id && n === epoch; }
function begin(text = "") { clearTimeout(timer); busy.value = true; failed.value = false; message.value = text; return ++epoch; }
function fail(text: string) { busy.value = false; failed.value = true; message.value = text; }

async function loadQuota(force = false) {
  if (!account.value || nonce.value) return;
  if (!force && quota.value && Date.now() - fetchedAt < 30_000) return;
  quotaLoading.value = true;
  quotaError.value = "";
  try {
    const data = await antigravity.quota(id);
    if (controller.signal.aborted) return;
    if (!data.ok || (!data.pools?.length && !data.model_windows?.length)) throw Error();
    quota.value = data;
    fetchedAt = Date.now();
  } catch (err) {
    if (!controller.signal.aborted) quotaError.value = readableError(err, "额度读取失败，请确认授权仍有效。");
  } finally {
    if (!controller.signal.aborted) quotaLoading.value = false;
  }
}

watch(account, v => {
  if (v && !nonce.value) void loadQuota(false);
});

tickTimer = window.setInterval(() => { nowMs.value = Date.now(); }, 60_000);
onBeforeUnmount(() => {
  clearTimeout(timer);
  clearInterval(tickTimer);
  controller.abort();
  epoch++;
  forget();
  if (nonce.value) void antigravity.cancel(id, nonce.value).catch(() => {});
});

async function sync(after = false) {
  if (locked.value && !after) return;
  const n = begin("正在同步模型…");
  try {
    const data = await antigravity.sync(id);
    if (!live(n)) return;
    if (!data.ok || !Number.isSafeInteger(data.total) || data.total < 1) throw Error();
    p.complete(`已同步 ${data.total} 个 Antigravity 模型。`);
  } catch (err) {
    if (live(n)) {
      if (after) p.complete("Antigravity 登录已保存，" + readableError(err, "未确认目录更新，请重试。"));
      else fail(readableError(err, "同步失败，请检查站点、登录状态和重名模型。"));
    }
  } finally { if (live(n)) busy.value = false; }
}

async function receive(n: number, v: Session, initiated: boolean) {
  if (!live(n)) {
    if (initiated && v.status === "pending" && v.login_id) void antigravity.cancel(id, v.login_id).catch(() => {});
    return;
  }
  busy.value = false;
  if (v.status === "pending") {
    if (!v.login_id || !/^[a-f0-9]{32}$/.test(v.login_id) || !Number.isSafeInteger(v.expires_in) ||
      v.expires_in == null || v.expires_in < 0 || v.expires_in > 300 || (nonce.value && nonce.value !== v.login_id)) throw Error();
    if (!nonce.value) until = Date.now() + v.expires_in * 1000;
    nonce.value = v.login_id;
    if (Date.now() > until + 1500) { await cancel(); return; }
    message.value = "请打开登录页并在浏览器中授权。返回后自动同步模型。";
    timer = window.setTimeout(() => void status(n), 1200);
    return;
  }
  const authorized = (initiated || !!nonce.value) && v.status === "success";
  nonce.value = "";
  if (!["idle", "success", "expired"].includes(v.status)) throw Error();
  quota.value = undefined;
  session.value = v;
  message.value = "";
  if (authorized) await sync(true);
}

async function status(n: number) {
  try { await receive(n, await antigravity.status(id, nonce.value, controller.signal), false); }
  catch (err) {
    if (live(n)) {
      if (nonce.value) void antigravity.cancel(id, nonce.value).catch(() => {});
      nonce.value = ""; session.value = undefined; fail(readableError(err, "未确认授权结果，请重新核对登录状态。"));
    }
  }
}
function check() { if (!locked.value) void status(begin("正在核对登录…")); }
watch(() => p.disabled, v => { if (!v && !session.value && !nonce.value) check(); }, { immediate: true });

async function start() {
  if (locked.value || nonce.value) return;
  const n = begin("正在准备授权…");
  try { await receive(n, await antigravity.start(id), true); }
  catch (err) { if (live(n)) fail(readableError(err, "无法启动授权，请检查站点和本机回调端口。")); }
}
async function open() {
  const n = epoch;
  try { if (!await antigravity.open(id, nonce.value)) throw Error(); }
  catch (err) { if (live(n)) fail(readableError(err, "无法打开浏览器，请检查桌面连接。")); }
}
async function choose() {
  const control = input.value, file = control?.files?.[0];
  if (control) control.value = "";
  if (!file || locked.value || nonce.value) return;
  const n = begin();
  try {
    const data = await readLogin(file);
    if (live(n)) { draft = data; expires.value = new Date(data.expires_at).toLocaleString("zh-CN"); }
  } catch (err) { if (live(n)) fail(readableError(err, "无法导入，请检查访问令牌和带时区的有效期。")); }
  finally { if (live(n)) busy.value = false; }
}
async function submit() {
  if (!draft || locked.value || nonce.value) return;
  const data = draft; forget();
  const n = begin("正在验证登录资料…");
  try { await receive(n, await antigravity.import(id, data), true); }
  catch (err) { if (live(n)) { session.value = undefined; fail(readableError(err, "验证或保存未确认，请重新核对。")); } }
}
async function cancel() {
  if (!nonce.value || locked.value) return;
  const n = begin(), key = nonce.value;
  try {
    const data = await antigravity.cancel(id, key);
    if (!live(n)) return;
    if (data.ok !== true || data.status !== "cancelled") throw Error();
    nonce.value = ""; busy.value = false; message.value = "登录已取消。";
    if (!session.value) check();
  } catch (err) { if (live(n)) { nonce.value = ""; session.value = undefined; fail(readableError(err, "取消结果未确认，请重新核对。")); } }
}
async function logout() {
  confirm.value = false;
  if (locked.value) return;
  const n = begin();
  try {
    const r = await antigravity.logout(id);
    if (!live(n)) return;
    if (!r.ok) throw Error();
    session.value = { status: "idle" };
    quota.value = undefined;
    p.complete("已清除本机 Antigravity 授权。");
  } catch (err) { if (live(n)) fail(readableError(err, "退出未确认，请刷新后核对。")); }
  finally { if (live(n)) busy.value = false; }
}

const pools = computed(() => {
  const raw = quota.value?.pools || [];
  if (raw.length) {
    const map = new Map<string, Array<{ label: string; full: string; percent: number | null; resetTime: string | null; order: number }>>();
    for (const w of raw) {
      const poolName = w.pool || "配额";
      const n = normWin(w.name);
      const list = map.get(poolName) || [];
      list.push({ label: n.label, full: n.full, percent: w.remaining_percent ?? null, resetTime: w.reset_time ?? null, order: w.span_seconds ?? n.order });
      map.set(poolName, list);
    }
    return [...map.entries()].map(([name, wins]) => {
      wins.sort((a, b) => a.order - b.order);
      const vals = wins.map(x => x.percent).filter((x): x is number => x !== null && Number.isFinite(x));
      return { name, wins, minPct: vals.length ? Math.min(...vals) : null };
    });
  }
  return (quota.value?.summary?.groups || []).map(g => {
    const name = String(g.display_name || "配额分组").replace(/\s+models$/i, "").replace(/ and /g, " & ");
    const wins = (g.buckets || []).map(b => {
      const n = normWin(b.display_name || b.bucket_id, b.window);
      return { label: n.label, full: n.full, percent: b.remaining_percent ?? null, resetTime: b.reset_time ?? null, order: n.order };
    }).sort((a, b) => a.order - b.order);
    const vals = wins.map(x => x.percent).filter((x): x is number => x !== null && Number.isFinite(x));
    return { name, wins, minPct: vals.length ? Math.min(...vals) : null };
  });
});

const lowestStatus = computed(() => {
  let pool = "", win = "", pct: number | null = null, reset: string | null = null;
  for (const pl of pools.value) {
    for (const w of pl.wins) {
      if (w.percent === null) continue;
      if (pct === null || w.percent < pct) { pct = w.percent; pool = pl.name; win = w.label; reset = w.resetTime; }
    }
  }
  return { pool, win, pct, reset, tone: remainTone(pct) };
});

const filteredModels = computed(() => {
  const q = modelQuery.value.trim().toLowerCase();
  return (quota.value?.model_windows || []).filter(m => {
    if (poolFilter.value !== "all" && m.pool && m.pool !== poolFilter.value) return false;
    if (!q) return true;
    return `${m.name || ""} ${m.model_id || ""}`.toLowerCase().includes(q);
  });
});
const agMoreOptions = computed<DropdownOption[]>(() => {
  const list: DropdownOption[] = [];
  if (session.value) list.push({ label: account.value ? "重新导入 JSON" : "导入登录 JSON", key: "import" });
  if (account.value) list.push({ label: "刷新配额", key: "refresh-quota" });
  if (account.value || session.value?.status === "expired") {
    list.push({ type: "divider", key: "div" });
    list.push({ label: "退出登录", key: "logout" });
  }
  return list;
});
function onAgMore(key: string) {
  if (locked.value) return;
  if (key === "import") input.value?.click();
  else if (key === "refresh-quota") void loadQuota(true);
  else if (key === "logout") confirm.value = true;
}
</script>

<template>
  <div class="ag-box" data-provider-format="antigravity" aria-label="Antigravity 账号与配额">
    <ProviderAccountCard
      :avatar="(account || 'A').slice(0, 1).toUpperCase()"
      tone="blue"
      :title="account ? `${account}${session?.tier ? ' · ' + session.tier : ''}` : session?.status === 'expired' ? '登录已过期' : '尚未登录'"
      :state-text="account ? '已连接' : nonce ? '等待授权…' : session?.status === 'expired' ? '已过期' : '未登录'"
      :state-tone="account ? 'on' : (nonce || session?.status === 'expired') ? 'warn' : 'off'"
      :subtitle="(message && !failed ? message : '') || (!browser ? '宿主未配置 Google 桌面授权，可导入 24 小时内的 JSON 登录资料并同步模型。' : '登录后可查看额度，同步模型后可选择已授权模型对话。')"
    >
      <template #actions>
        <template v-if="nonce">
          <NButton size="small" type="primary" :disabled="locked" @click="open">打开登录页</NButton>
          <NButton size="small" quaternary :disabled="locked" @click="cancel">取消登录</NButton>
        </template>
        <NButton v-else-if="!session" size="small" :disabled="locked" @click="check">重新核对</NButton>
        <template v-else>
          <NButton v-if="browser" size="small" :type="account ? 'default' : 'primary'" :disabled="locked" @click="start">{{ account ? "重新登录" : "应用内登录" }}</NButton>
          <NButton v-else size="small" :type="account ? 'default' : 'primary'" :disabled="locked" @click="input?.click()">{{ account ? "重新导入" : "导入登录" }}</NButton>
          <NButton v-if="account" size="small" :disabled="locked" @click="sync()">同步模型</NButton>
          <NDropdown v-if="agMoreOptions.length" trigger="click" :options="agMoreOptions" @select="onAgMore">
            <NButton size="small" quaternary :disabled="locked || quotaLoading" aria-label="更多账号操作">···</NButton>
          </NDropdown>
        </template>
      </template>
    </ProviderAccountCard>
    <input ref="input" hidden type="file" accept=".json,application/json" aria-label="Antigravity 登录文件" @change="choose" />
    <p v-if="failed && message" role="alert" class="ag-err">{{ message }}</p>

    <div v-if="account && !nonce" class="ag-quota-panel">
      <p v-if="quotaError" class="models-err" role="alert">{{ quotaError }}</p>
      <div v-else-if="quotaLoading && !quota" class="ag-sk-grid" aria-label="正在加载配额">
        <span class="ag-sk" v-for="i in 3" :key="i" />
      </div>
      <template v-else-if="pools.length">
        <div v-if="lowestStatus.pct !== null" class="ag-strip" :class="'tone-' + lowestStatus.tone">
          <span class="ag-dot" />
          <span>最低水位：<b>{{ lowestStatus.pool }} · {{ lowestStatus.win }}</b> 剩余 {{ fmtPct(lowestStatus.pct) }}</span>
          <small v-if="lowestStatus.reset">{{ fmtCountdown(lowestStatus.reset) }}</small>
        </div>

        <div class="ag-pools">
          <button
            v-for="pl in pools"
            :key="pl.name"
            type="button"
            class="ag-pool-card"
            :class="{ 'is-active': poolFilter === pl.name }"
            @click="poolFilter = poolFilter === pl.name ? 'all' : pl.name; modelsOpen = true"
          >
            <div class="ag-pool-name">{{ pl.name }}</div>
            <div class="ag-rings">
              <NTooltip v-for="(w, wi) in pl.wins" :key="wi">
                <template #trigger>
                  <div class="ag-ring">
                    <svg :width="RING_SIZE" :height="RING_SIZE" :viewBox="`0 0 ${RING_SIZE} ${RING_SIZE}`" aria-hidden="true">
                      <circle :cx="RING_SIZE / 2" :cy="RING_SIZE / 2" :r="RING_R" fill="none" stroke="color-mix(in oklab, var(--text-1) 9%, transparent)" :stroke-width="RING_STROKE" />
                      <circle
                        v-if="w.percent !== null"
                        :cx="RING_SIZE / 2" :cy="RING_SIZE / 2" :r="RING_R" fill="none"
                        :stroke="ringColor(remainTone(w.percent))" :stroke-width="RING_STROKE"
                        stroke-linecap="round" :stroke-dasharray="RING_C" :stroke-dashoffset="dashOffset(w.percent)"
                        :transform="`rotate(-90 ${RING_SIZE / 2} ${RING_SIZE / 2})`"
                        style="transition: stroke-dashoffset var(--dur-3) var(--ease-standard)"
                      />
                      <text :x="RING_SIZE / 2" :y="RING_SIZE / 2 + 4" text-anchor="middle" class="ag-ring-pct">{{ fmtPct(w.percent) }}</text>
                    </svg>
                    <small class="ag-ring-lbl">{{ w.label }}</small>
                  </div>
                </template>
                {{ w.full }} · 剩余 {{ fmtPct(w.percent) }}{{ w.resetTime ? ` · 重置 ${fmtReset(w.resetTime)}（${fmtCountdown(w.resetTime)}）` : "" }}
              </NTooltip>
            </div>
          </button>
        </div>

        <div v-if="quota?.model_windows?.length" class="ag-drawer">
          <button type="button" class="ag-drawer-btn" :aria-expanded="modelsOpen" @click="modelsOpen = !modelsOpen">
            <span>{{ modelsOpen ? "收起模型明细" : `查看模型明细（${filteredModels.length}）` }}</span>
            <span>{{ modelsOpen ? "▴" : "▾" }}</span>
          </button>
          <NCollapseTransition :show="modelsOpen">
            <div class="ag-drawer-body">
              <NInput v-model:value="modelQuery" size="small" clearable placeholder="筛选模型名称…" :input-props="{ 'aria-label': '筛选模型名称' }" />
              <div class="ag-model-grid">
                <div v-for="(m, mi) in filteredModels" :key="mi" class="ag-model-chip" :class="'tone-' + remainTone(m.remaining_percent)">
                  <span class="ag-chip-name">{{ m.name || m.model_id }}</span>
                  <span class="ag-chip-pct">{{ fmtPct(m.remaining_percent) }}</span>
                </div>
              </div>
            </div>
          </NCollapseTransition>
        </div>
      </template>
    </div>

    <NModal :show="!!expires" preset="dialog" style="width: min(446px, 94vw)" title="验证并导入 Antigravity 登录？"
      positive-text="验证并导入" negative-text="取消" @positive-click="submit" @negative-click="forget" @update:show="v => { if (!v) forget(); }">
      将直连 Google 验证访问令牌，有效期至 {{ expires }}。通过后加密保存并同步模型。{{ account ? "原登录资料将被替换。" : "" }}
    </NModal>
    <NModal v-model:show="confirm" preset="dialog" style="width: min(446px, 94vw)" type="warning" title="退出 Antigravity？"
      positive-text="退出" negative-text="取消" @positive-click="logout">
      仅清除本机供应商授权，保留已同步模型。协作账号不受影响。
    </NModal>
  </div>
</template>

<style scoped>
.ag-box { display: grid; gap: 12px; min-width: 0; line-height: 1.55; overflow-wrap: anywhere; }
.ag-err { margin: 0; color: var(--error); font-size: 12px; line-height: 1.5; }
.ag-quota-panel { display: grid; gap: 10px; }
.ag-strip { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 12px; border-radius: var(--r-md); background: var(--surface, var(--bg-elevated)); border: 1px solid var(--border); font-size: 12.5px; }
.ag-dot { width: 8px; height: 8px; border-radius: 999px; background: var(--accent, #3b82f6); flex: none; }
.ag-strip.tone-warn .ag-dot { background: var(--warning, #f59e0b); }
.ag-strip.tone-danger .ag-dot { background: var(--error, #ef4444); }
.ag-pools { display: grid; grid-template-columns: repeat(auto-fit, minmax(176px, 1fr)); gap: 10px; }
.ag-pool-card {
  display: grid; gap: 8px; padding: 12px; border-radius: var(--r-md); text-align: center;
  background: var(--surface, var(--bg-elevated)); border: 1px solid var(--border); cursor: pointer;
  transition: border-color var(--dur-2) var(--ease-standard), background var(--dur-2) var(--ease-standard);
}
.ag-pool-card:hover { background: var(--bg-hover); }
.ag-pool-card.is-active { border-color: var(--accent); background: color-mix(in oklab, var(--accent) 8%, var(--bg-panel)); }
.ag-pool-name { font-size: 13px; font-weight: 600; color: var(--text-1); }
.ag-rings { display: flex; justify-content: center; gap: 14px; flex-wrap: wrap; }
.ag-ring { display: grid; justify-items: center; gap: 3px; }
.ag-ring-pct { fill: var(--text-1); font-size: 12px; font-weight: 600; font-variant-numeric: tabular-nums; }
.ag-ring-lbl { font-size: 11px; color: var(--text-3); }
.ag-drawer { display: grid; gap: 6px; }
.ag-drawer-btn { display: flex; align-items: center; justify-content: space-between; padding: 6px 10px; border-radius: var(--r-md); background: var(--bg-hover); border: 0; color: var(--text-2); font: inherit; font-size: 12px; cursor: pointer; }
.ag-drawer-body { display: grid; gap: 8px; padding-top: 4px; }
.ag-model-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(180px, 1fr)); gap: 6px; }
.ag-model-chip { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding: 6px 10px; border-radius: var(--r-md); background: var(--surface, var(--bg-elevated)); border: 1px solid var(--border); font-size: 12px; }
.ag-chip-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-1); }
.ag-chip-pct { font-weight: 600; font-variant-numeric: tabular-nums; color: var(--accent, #3b82f6); }
.ag-model-chip.tone-warn .ag-chip-pct { color: var(--warning, #d97706); }
.ag-model-chip.tone-danger .ag-chip-pct { color: var(--error, #dc2626); }
.ag-sk-grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
.ag-sk { height: 112px; border-radius: var(--r-md); background: var(--bg-hover); }
</style>
