<script setup lang="ts">
/** Kiro 登录与剩余积分仪表（1:1 复刻 client/src/components/settings/KiroQuotaSection.tsx 进度条 + 60s 轮询）。 */
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton, NModal } from "naive-ui";
import type { KiroQuotaOut, ProviderOut } from "../../../../client/src/api/client";
import { ApiError } from "../../../../client/src/api/client.transport";
import { readableError } from "../../core/errorMessage";
import { kiro, readLogin, type ImportData } from "../../adapters/kiro";
import ProviderAccountCard from "./ProviderAccountCard.vue";

const p = defineProps<{ provider: ProviderOut; disabled: boolean; complete: (text: string) => void }>();
const id = p.provider.id;
const state = ref("loading"), action = ref(""), message = ref(""), failed = ref(false), confirmLogout = ref(false);
const input = shallowRef<HTMLInputElement>();
const selected = ref<{ region: string; expires: string }>();
const quotaData = shallowRef<KiroQuotaOut>();
const quotaLoading = ref(false);
let draft: ImportData | undefined, epoch = 0, active = true, pollTimer = 0;

const busy = computed(() => !!action.value || p.disabled);
const signed = computed(() => state.value === "logged_in");

function current(n: number) { return active && id === p.provider.id && n === epoch; }
function begin(name: string) { action.value = name; message.value = ""; failed.value = false; return ++epoch; }
function error(text: string) { failed.value = true; message.value = text; }
function forget() { draft = undefined; selected.value = undefined; }

function fmtCredits(v: number | null | undefined): string {
  if (v === null || v === undefined) return "--";
  const n = Number(v);
  return !Number.isFinite(n) ? "--" : Number.isInteger(n) ? String(n) : n.toFixed(1);
}
function fmtResetTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${pad(t.getHours())}:${pad(t.getMinutes())}`;
}

const limitVal = computed(() => Number(quotaData.value?.limit ?? 0));
const usedVal = computed(() => Number(quotaData.value?.used ?? 0));
const remainingVal = computed(() => Number(quotaData.value?.remaining ?? 0));
const percentUsed = computed(() => (limitVal.value > 0 ? Math.min(100, Math.round((usedVal.value / limitVal.value) * 1000) / 10) : null));
const isWarn = computed(() => percentUsed.value !== null && percentUsed.value >= 80);
const resetText = computed(() => fmtResetTime(quotaData.value?.reset_at));

async function loadQuota(force = false) {
  if (!signed.value || !active) return;
  quotaLoading.value = true;
  try {
    const result = await kiro.quota(id, { force });
    if (!active) return;
    quotaData.value = result;
  } catch (e) {
    if (!active) return;
    if (e instanceof ApiError && e.status === 401) { state.value = "expired"; error(readableError(e, "登录资料已失效，请重新导入。")); }
    else error(readableError(e, "未能取得积分，请稍后重试。"));
  } finally {
    if (active) quotaLoading.value = false;
  }
}

watch(signed, v => {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = 0; }
  if (v) {
    void loadQuota(false);
    pollTimer = window.setInterval(() => void loadQuota(false), 60_000);
  } else {
    quotaData.value = undefined;
  }
});

onBeforeUnmount(() => {
  active = false;
  epoch++;
  if (pollTimer) clearInterval(pollTimer);
  forget();
});

async function check() {
  if (busy.value) return;
  const n = begin("status");
  try {
    const result = await kiro.status(id);
    if (!current(n)) return;
    if (!["pending", "logged_in", "expired"].includes(result.status)) throw Error();
    state.value = result.status;
  } catch (e) {
    if (!current(n)) return;
    state.value = "unavailable";
    error(readableError(e, "未能核对登录资料。旧账号需另建独立供应商。"));
  } finally { if (current(n)) action.value = ""; }
}
watch(() => p.disabled, disabled => { if (!disabled && state.value === "loading") void check(); }, { immediate: true });

async function choose() {
  const control = input.value, file = control?.files?.[0];
  if (control) control.value = "";
  if (!file || busy.value) return;
  const n = begin("read");
  try {
    const parsed = await readLogin(file, p.provider.base_url || "");
    if (!current(n)) return;
    draft = parsed;
    selected.value = { region: parsed.region, expires: new Date(parsed.expires_at).toLocaleString("zh-CN") };
  } catch (err) {
    if (current(n)) error(readableError(err, "无法导入。请检查 JSON 中的访问令牌、区域和带时区的有效期。"));
  } finally { if (current(n)) action.value = ""; }
}
async function syncModels(n: number, after = false) {
  action.value = "sync";
  try {
    const reply = await kiro.sync(id);
    if (!current(n)) return;
    if (!Number.isSafeInteger(reply.synced) || reply.synced < 1 || reply.models?.length !== reply.synced) throw Error();
    p.complete(`已同步 ${reply.synced} 个内置模型。`);
  } catch (e) {
    if (!current(n)) return;
    if (e instanceof ApiError && e.status === 401) state.value = "expired";
    if (after) p.complete("登录资料已验证，" + readableError(e, "模型同步失败，请重试。"));
    else error(readableError(e, "无法同步内置模型，请核对登录状态和重名模型。"));
  } finally { if (current(n)) action.value = ""; }
}
async function submit() {
  if (!draft || busy.value) return;
  const data = draft;
  forget();
  const n = begin("import");
  try {
    const reply = await kiro.start(id, data);
    if (!current(n)) return;
    if (reply.status === "cancelled") { message.value = "已取消导入。"; return; }
    if (reply.status !== "logged_in" || reply.region !== data.region) throw Error();
    state.value = "logged_in";
    await syncModels(n, true);
  } catch (e) {
    if (current(n)) error(readableError(e, e instanceof ApiError && e.status === 401 ? "登录资料已失效，请重新导入。" : "验证失败。请检查资料、区域和网络后重试。"));
  } finally { if (current(n)) action.value = ""; }
}
const stopping = ref(false);
async function cancel() {
  if (action.value !== "import" || stopping.value) return;
  const n = epoch;
  stopping.value = true;
  try {
    const reply = await kiro.cancel(id);
    if (!current(n) || action.value !== "import") return;
    if (reply.ok !== true) throw Error();
    epoch++; action.value = ""; message.value = "已取消导入。";
  } catch (err) { if (current(n) && action.value === "import") error(readableError(err, "未能确认取消，正在等待验证结果。")); }
  finally { stopping.value = false; }
}
async function logout() {
  confirmLogout.value = false;
  if (busy.value) return;
  const n = begin("logout");
  try {
    const reply = await kiro.logout(id);
    if (!current(n)) return;
    if (reply.ok !== true) throw Error();
    state.value = "pending";
    p.complete("已清除本机 Kiro 登录资料。");
  } catch (err) { if (current(n)) error(readableError(err, "未确认退出，请刷新后核对。")); }
  finally { if (current(n)) action.value = ""; }
}
</script>

<template>
  <div class="kiro-box" data-provider-format="kiro" aria-label="Kiro 登录与积分">
    <ProviderAccountCard
      avatar="K"
      tone="violet"
      :title="signed ? '已导入登录资料' : state === 'expired' ? '登录资料已过期' : state === 'loading' ? '正在核对登录资料' : state === 'unavailable' ? '登录状态未知' : '待导入登录资料'"
      :state-text="signed ? '已连接' : state === 'expired' ? '已过期' : '未登录'"
      :state-tone="signed ? 'on' : state === 'expired' ? 'warn' : 'off'"
      :subtitle="(message && !failed ? message : '') || (action === 'import' ? '正在验证登录资料…' : action === 'sync' ? '正在同步内置模型…' : '选择导出的 JSON（含 accessToken、region 和 expiresAt），验证后可查看积分与同步模型。')"
    >
      <template #actions>
        <NButton v-if="state === 'unavailable'" size="small" :disabled="busy" @click="check">重试</NButton>
        <NButton v-else-if="action === 'import'" size="small" :loading="stopping" @click="cancel">取消导入</NButton>
        <template v-else>
          <NButton size="small" :type="signed ? 'default' : 'primary'" :disabled="busy" @click="input?.click()">{{ signed ? "重新导入" : "导入登录" }}</NButton>
          <NButton v-if="signed" size="small" :disabled="busy" @click="syncModels(begin('sync'))">同步模型</NButton>
          <NButton v-if="signed" size="small" quaternary :disabled="busy || quotaLoading" @click="loadQuota(true)">刷新积分</NButton>
          <NButton v-if="signed || state === 'expired'" size="small" quaternary :disabled="busy" @click="confirmLogout = true">退出</NButton>
        </template>
      </template>
    </ProviderAccountCard>
    <input ref="input" hidden type="file" accept=".json,application/json" aria-label="Kiro 登录文件" @change="choose" />
    <p v-if="failed && message" role="alert" class="kiro-err">{{ message }}</p>

    <div v-if="signed" class="kiro-quota-card" :class="isWarn ? 'tone-warn' : 'tone-normal'">
      <div class="kiro-q-head">
        <strong>剩余积分{{ quotaData?.account ? ` · ${quotaData.account}` : "" }}</strong>
        <span class="kiro-q-pct">{{ percentUsed !== null ? `${percentUsed.toFixed(1)}%` : "--" }}</span>
      </div>
      <div v-if="quotaLoading && !quotaData" class="kiro-sk" aria-label="正在加载积分信息" />
      <template v-else-if="quotaData && quotaData.available">
        <div class="kiro-bar"><div class="kiro-bar-fill" :style="{ width: (percentUsed ?? 0) + '%' }" /></div>
        <div class="kiro-q-foot">
          剩余 <b>{{ fmtCredits(remainingVal) }}</b> / 总量 {{ fmtCredits(limitVal) }}（已用 {{ fmtCredits(usedVal) }}）
        </div>
        <small v-if="resetText" class="kiro-reset">下次重置：{{ resetText }}</small>
      </template>
      <small v-else class="kiro-reset">未获取到积分数据，请稍后刷新。</small>
    </div>

    <NModal :show="!!selected" preset="dialog" style="width: min(446px, 94vw)" title="验证并导入 Kiro 登录？"
      positive-text="验证并导入" negative-text="取消" @positive-click="submit" @negative-click="forget" @update:show="v => { if (!v) forget(); }">
      将直连 {{ selected?.region }} 区域查询积分。验证通过后加密保存至 {{ selected?.expires }} 到期的访问令牌，并同步内置模型。{{ signed ? "原登录资料将被替换。" : "" }}
    </NModal>
    <NModal v-model:show="confirmLogout" preset="dialog" style="width: min(446px, 94vw)" type="warning" title="退出 Kiro 登录？"
      positive-text="退出" negative-text="取消" @positive-click="logout">
      清除当前供应商在本机保存的登录资料，保留已同步的模型与自定义设置。
    </NModal>
  </div>
</template>

<style scoped>
.kiro-box { display: grid; gap: 12px; line-height: 1.55; overflow-wrap: anywhere; min-width: 0; }
.kiro-err { margin: 0; color: var(--error); font-size: 12px; line-height: 1.5; }
.kiro-quota-card { display: grid; gap: 8px; padding: 12px 14px; border-radius: var(--r-md); background: var(--surface, var(--bg-elevated)); border: 1px solid var(--border); --bar: var(--accent); }
.kiro-quota-card.tone-warn { --bar: var(--warning, #f59e0b); }
.kiro-q-head { display: flex; align-items: baseline; justify-content: space-between; font-size: 13px; color: var(--text-1); }
.kiro-q-pct { font-weight: 600; color: var(--bar); font-variant-numeric: tabular-nums; }
.kiro-bar { height: 6px; border-radius: 999px; background: color-mix(in oklab, var(--text-1) 8%, transparent); overflow: hidden; }
.kiro-bar-fill { height: 100%; border-radius: 999px; background: var(--bar); transition: width var(--dur-3) var(--ease-standard); }
.kiro-q-foot, .kiro-reset { font-size: 12px; color: var(--text-3); font-variant-numeric: tabular-nums; }
.kiro-sk { height: 32px; border-radius: var(--r-md); background: var(--bg-hover); }
</style>
