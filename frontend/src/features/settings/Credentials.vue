<script setup lang="ts">
/** 多凭据管理与轮转策略（1:1 复刻 ModelsPanel.Connection.tsx + Credentials 授权流）。 */
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { NButton, NInput, NInputNumber, NModal, NPopconfirm, NTooltip } from "naive-ui";
import { revealOnce } from "../../adapters/credentials";
import { api, type ProviderOut } from "../../../../client/src/api/client";
import { readableError } from "../../core/errorMessage";

type Credential = Awaited<ReturnType<typeof api.listProviderCredentials>>[number] & { key_revision?: string; last_error?: string | null };
const { provider, disabled, protectedStorage } = defineProps<{
  provider: ProviderOut;
  disabled: boolean;
  protectedStorage: boolean;
}>();
const emit = defineEmits<{ changed: [message: string]; strategy: [value: string] }>();

const records = shallowRef<Credential[]>([]);
const editing = shallowRef<Credential>();
const modal = ref(false), busy = ref(false), loading = ref(true), loadError = ref(""), error = ref("");
const secret = ref(""), label = ref(""), priority = ref<number | null>(0);
const visible = ref(""), inspect = ref<number>();
const controller = new AbortController();
const approving = shallowRef<Credential>();
const strategy = computed(() => provider.credential_strategy === "priority" ? "priority" : "sticky");

const STRATEGY_OPTS = [
  { value: "sticky", label: "粘性优先" },
  { value: "priority", label: "按优先级" },
];

function granted(item: Credential) {
  return !!provider.base_url && item.extra?.approved_base === provider.base_url && item.extra?.approved_format === provider.api_format;
}
function mayApprove(item: Credential) {
  return item.is_active && provider.is_active && !!item.key_revision && !!provider.base_url &&
    /^https?:\/\//.test(provider.base_url) &&
    ["openai", "anthropic", "openai-responses", "gemini", "ollama", "commandcode"].includes(provider.api_format);
}
function statusText(item: Credential) {
  if (!item.is_active || item.status === "disabled") return "已停用";
  if (item.demoted || item.status === "cooldown") return "暂缓使用";
  if (item.status === "error" || item.status === "invalid") return "异常";
  if (item.status === "exhausted") return "额度耗尽";
  return "正常";
}
function statusTone(item: Credential) {
  if (!item.is_active || item.status === "disabled") return "off";
  if (item.demoted || item.status === "cooldown") return "warn";
  if (item.status === "error" || item.status === "invalid" || item.status === "exhausted") return "err";
  return "on";
}
const currentId = computed(() => records.value.find(r => r.is_active && !r.demoted && r.status !== "error" && r.status !== "invalid" && r.status !== "exhausted")?.id);

async function fetchList() {
  loading.value = true;
  loadError.value = "";
  try {
    const data = await api.listProviderCredentials(provider.id, controller.signal);
    if (!controller.signal.aborted) records.value = data.filter(v => v.provider_id === provider.id);
  } catch (err) {
    if (!controller.signal.aborted) loadError.value = readableError(err, "凭据列表读取失败，请点击重试。");
  } finally {
    if (!controller.signal.aborted) loading.value = false;
  }
}

async function permission(item: Credential, enable: boolean, skipConfirm = false) {
  if (enable && !skipConfirm && approving.value?.id !== item.id) return;
  if (enable && !mayApprove(item)) return;
  await change(async () => {
    const result: Credential = await api.updateProviderCredential(item.id, enable
      ? { allow_send_to: provider.base_url, allow_format: provider.api_format, key_revision: item.key_revision }
      : { allow_send_to: null });
    return result.provider_id === provider.id && result.id === item.id &&
      (enable ? result.key_revision === item.key_revision && granted(result) : !result.extra?.approved_base);
  });
  approving.value = undefined;
}

let expiry = 0, version = 0;
function hide() {
  visible.value = "";
  inspect.value = undefined;
  version++;
  clearTimeout(expiry);
}
function blur() { if (visible.value) hide(); }
function dismiss() {
  if (busy.value) return;
  secret.value = "";
  modal.value = false;
  editing.value = undefined;
}
onBeforeUnmount(() => {
  controller.abort();
  hide();
  secret.value = "";
  window.removeEventListener("blur", blur);
});
onMounted(() => {
  window.addEventListener("blur", blur);
  void fetchList();
});
watch(() => [provider.id, provider.base_url, provider.api_format, provider.is_active], () => {
  if (!busy.value) void fetchList();
});

function edit(item?: Credential) {
  hide();
  editing.value = item;
  label.value = item?.label ?? "";
  priority.value = item?.priority ?? 0;
  secret.value = "";
  error.value = "";
  modal.value = true;
}
async function change(work: () => Promise<boolean>) {
  if (disabled || busy.value) return;
  busy.value = true;
  error.value = "";
  hide();
  try {
    const ok = await work();
    if (controller.signal.aborted) return;
    if (!ok) throw Error();
    modal.value = false;
    secret.value = "";
    await fetchList();
    emit("changed", "凭据已更新");
  } catch (err) {
    if (!controller.signal.aborted) error.value = readableError(err, "未能确认凭据变更，请刷新后核对。");
  } finally {
    busy.value = false;
  }
}
async function save(autoAuthorize = false) {
  const row = editing.value;
  if (!row && !secret.value.trim()) return;
  const data = { label: label.value.trim(), priority: priority.value ?? 0, ...(secret.value.trim() ? { api_key: secret.value.trim() } : {}) };
  await change(async () => {
    const result: Credential = row
      ? await api.updateProviderCredential(row.id, data)
      : await api.createProviderCredential(provider.id, data);
    const ok = result.provider_id === provider.id && (!row || row.id === result.id) && result.has_api_key;
    if (!ok) return false;
    if (autoAuthorize && protectedStorage && mayApprove(result)) {
      const approved: Credential = await api.updateProviderCredential(result.id, {
        allow_send_to: provider.base_url,
        allow_format: provider.api_format,
        key_revision: result.key_revision,
      });
      return approved.id === result.id && granted(approved);
    }
    return true;
  });
}
async function show(row: Credential) {
  if (busy.value || disabled) return;
  hide();
  const stamp = version;
  busy.value = true;
  error.value = "";
  try {
    const result = await revealOnce(row.id, controller.signal);
    if (stamp !== version || controller.signal.aborted) return;
    if (!result) throw Error();
    inspect.value = row.id;
    visible.value = result;
    expiry = window.setTimeout(hide, 15000);
  } catch (err) {
    if (!controller.signal.aborted) error.value = readableError(err, "未获准显示密钥，或凭据已变更。");
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <section class="credentials" aria-label="供应商凭据">
    <div class="cred-head">
      <div class="ui-segmented" role="group" aria-label="多凭据轮转策略">
        <button v-for="opt in STRATEGY_OPTS" :key="opt.value" type="button"
          :class="{ 'is-active': strategy === opt.value }"
          :aria-pressed="strategy === opt.value"
          :disabled="disabled || busy"
          @click="strategy !== opt.value && emit('strategy', opt.value)">
          {{ opt.label }}
        </button>
      </div>
      <NButton size="small" :disabled="disabled || busy" @click="edit()">添加 Key</NButton>
    </div>

    <div v-if="loadError" class="cred-err-bar" role="alert">
      <span>{{ loadError }}</span>
      <NButton size="tiny" @click="fetchList">重试</NButton>
    </div>
    <p v-if="error && !modal" class="models-err" role="alert">{{ error }}</p>
    <p v-if="!loading && !loadError && !records.length" class="models-hint">尚未添加任何 API Key。</p>

    <article v-for="item in records" :key="item.id" class="cred-row">
      <div class="cred-meta">
        <span class="cred-title">
          <strong>{{ item.label || "凭据 " + item.id }}</strong>
          <span class="cred-badge" :class="'is-' + statusTone(item)">{{ statusText(item) }}</span>
          <span v-if="item.id === currentId && records.length > 1" class="cred-badge is-current">当前使用</span>
          <span v-if="protectedStorage" class="cred-badge" :class="granted(item) ? 'is-on' : 'is-off'">
            {{ granted(item) ? "已授权发送" : "未授权发送" }}
          </span>
        </span>
        <small class="cred-sub">
          <code>{{ item.api_key_preview || "••••" }}</code>
          <span> · 优先级 {{ item.priority ?? 0 }}</span>
          <NTooltip v-if="protectedStorage && provider.base_url">
            <template #trigger><span class="cred-dest"> · {{ provider.api_format }}</span></template>
            目标地址：{{ provider.base_url }}
          </NTooltip>
        </small>
        <small v-if="item.last_error" class="cred-last-err" role="status">{{ item.last_error }}</small>
      </div>
      <div class="desk-tools">
        <NButton size="tiny" quaternary :disabled="busy || disabled" @click="edit(item)">编辑</NButton>
        <NButton v-if="protectedStorage && granted(item)" size="tiny" quaternary :disabled="busy || disabled" @click="permission(item, false)">撤销授权</NButton>
        <NButton v-else-if="protectedStorage && mayApprove(item)" size="tiny" type="primary" quaternary :disabled="busy || disabled" @click="hide(); approving = item">授权发送</NButton>
        <NButton v-if="item.has_api_key" size="tiny" quaternary :disabled="busy || disabled" @click="inspect === item.id ? hide() : show(item)">
          {{ inspect === item.id ? "隐藏" : "查看" }}
        </NButton>
        <NButton size="tiny" quaternary :disabled="busy || disabled" @click="change(async () => { const v = await api.updateProviderCredential(item.id, { is_active: !item.is_active }); return v.id === item.id && v.is_active !== item.is_active; })">
          {{ item.is_active ? "停用" : "启用" }}
        </NButton>
        <NButton v-if="item.demoted || item.status === 'error' || item.status === 'cooldown'" size="tiny" quaternary :disabled="busy || disabled"
          @click="change(async () => { const v = await api.resetProviderCredential(item.id); return v.id === item.id && v.status === 'ok'; })">恢复</NButton>
        <NPopconfirm :positive-button-props="{type:'error'}" positive-text="删除" negative-text="取消" @positive-click="change(async () => (await api.deleteProviderCredential(item.id)).ok)">
          <template #trigger><NButton size="tiny" type="error" quaternary :disabled="busy || disabled">删除</NButton></template>
          确定删除这条凭据？此操作无法撤销。
        </NPopconfirm>
      </div>
      <NInput v-if="inspect === item.id" readonly size="small" :value="visible" :input-props="{ 'aria-label': '临时显示密钥', autocomplete: 'off' }" />
    </article>

    <NModal :show="!!approving" preset="dialog" title="允许主对话发送？" :mask-closable="!busy" :close-on-esc="!busy"
      :closable="!busy" @update:show="v => { if (!v && !busy) approving = undefined; }">
      <p class="destination">{{ provider.name }} · {{ provider.api_format }}<br>{{ provider.base_url }}</p>
      <p>使用「{{ approving?.label || approving?.id }}」连接此地址。发送时会提交消息、上下文以及选中的文件和引用。可随时撤销后续发送。</p>
      <footer class="desk-tools">
        <NButton :disabled="busy" @click="approving = undefined">取消</NButton>
        <NButton type="primary" :loading="busy" @click="approving && permission(approving, true)">确认授权</NButton>
      </footer>
    </NModal>

    <NModal :show="modal" preset="dialog" :title="editing ? '编辑凭据' : '添加 Key'" :mask-closable="!busy" :close-on-esc="!busy"
      :closable="!busy" @update:show="v => { if (!v) dismiss(); }">
      <div class="desk-form">
        <NInput v-model:value="label" :maxlength="120" placeholder="名称（可选）" :input-props="{ 'aria-label': '凭据名称' }" />
        <NInput v-model:value="secret" type="password" :placeholder="editing ? '留空保留原 Key' : 'API Key'" :input-props="{ 'aria-label': 'API Key', autocomplete: 'new-password' }" />
        <small v-if="protectedStorage">{{ editing && granted(editing) ? "更换 Key 会撤销发送授权，可使用「保存并授权发送」立即重新授权。" : "可选择「保存并授权发送」一步完成登记与对话授权。" }}</small>
        <label>优先级（数字越小越优先）</label>
        <NInputNumber v-model:value="priority" :precision="0" :min="-2147483648" :max="2147483647" />
        <p v-if="error" class="models-err" role="alert">{{ error }}</p>
        <footer class="desk-tools">
          <NButton :disabled="busy" @click="dismiss">取消</NButton>
          <NButton :disabled="!editing && !secret.trim()" :loading="busy" @click="save(false)">仅保存</NButton>
          <NButton v-if="protectedStorage && provider.base_url && /^https?:\/\//.test(provider.base_url)" type="primary" :disabled="!editing && !secret.trim()" :loading="busy" @click="save(true)">保存并授权发送</NButton>
        </footer>
      </div>
    </NModal>
  </section>
</template>

<style scoped>
.destination { overflow-wrap: anywhere; line-height: 1.55; }
.credentials { display: grid; grid-template-columns: minmax(0, 1fr); gap: 8px; line-height: 1.5; overflow-wrap: anywhere; }
.cred-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
.cred-err-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; border-radius: var(--r-md); background: color-mix(in oklab, var(--error) 8%, var(--bg-panel)); color: var(--error); font-size: 12px; }
.cred-row { display: grid; gap: 6px; padding: 8px 10px; border-radius: var(--r-md); border: 1px solid var(--print-rule); background: var(--color-card); }
.cred-meta { display: grid; gap: 2px; min-width: 0; }
.cred-title { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; font-size: 12.5px; }
.cred-sub { color: var(--text-3); font-size: 11.5px; }
.cred-sub code { font-family: ui-monospace, monospace; font-size: 11px; color: var(--text-2); }
.cred-dest { cursor: help; }
.cred-last-err { color: var(--error); font-size: 11.5px; overflow-wrap: anywhere; }
.cred-badge { padding: 0 6px; border-radius: 999px; font-size: 11px; line-height: 1.65; }
.cred-badge.is-on { background: color-mix(in oklab, #16a34a 14%, transparent); color: #16a34a; }
.cred-badge.is-warn { background: color-mix(in oklab, #d97706 14%, transparent); color: #d97706; }
.cred-badge.is-err { background: color-mix(in oklab, var(--error) 14%, transparent); color: var(--error); }
.cred-badge.is-off { background: var(--print-wash); color: var(--text-3); }
.cred-badge.is-current { background: color-mix(in oklab, var(--accent) 16%, transparent); color: var(--accent); font-weight: 600; }
.credentials .desk-tools { display: flex; flex-wrap: wrap; justify-content: flex-start; gap: 2px; }
</style>
