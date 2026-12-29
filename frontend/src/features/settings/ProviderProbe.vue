<script setup lang="ts">
/** 供应商连通性测试（对齐 ModelsPanel.Connection.tsx：真实鉴权测试 + 代理网络探测）。 */
import { computed, onBeforeUnmount, ref, watch } from "vue";
import { NButton } from "naive-ui";
import { api, type ProviderOut } from "../../../../client/src/api/client";
import { post } from "../../../../client/src/api/client.transport";
import { OAUTH_FORMATS } from "../../native-desk/models";

const { provider, disabled, mode = "full" } = defineProps<{
  provider: ProviderOut;
  disabled: boolean;
  mode?: "full" | "proxy";
}>();

const testing = ref(false), proxyPending = ref(false), report = ref(""), failure = ref(false);
const isOAuth = computed(() => OAUTH_FORMATS.has(provider.api_format));
let epoch = 0;

function forget() {
  epoch++;
  testing.value = false;
  proxyPending.value = false;
  report.value = "";
  failure.value = false;
}
onBeforeUnmount(forget);
watch(() => [provider.id, provider.base_url, provider.proxy_mode, provider.proxy_url, provider.api_format], forget);

async function testProxy() {
  if (proxyPending.value || testing.value || disabled) return;
  const stamp = ++epoch;
  proxyPending.value = true;
  report.value = "";
  failure.value = false;
  try {
    const result = await api.testProviderProxy(provider.id);
    if (stamp !== epoch) return;
    if (!result.ok || !Number.isFinite(result.latency_ms)) {
      failure.value = true;
      report.value = result.error || "未确认网络可达。";
      return;
    }
    const code = "http_status" in result && typeof result.http_status === "number" ? " · HTTP " + result.http_status : "";
    report.value = (result.proxy ? "代理" : "直连") + "可达 · " + result.latency_ms + " ms" + code;
  } catch (err) {
    if (stamp === epoch) {
      failure.value = true;
      report.value = String(err || "无法测试代理配置，请检查地址与网络。");
    }
  } finally {
    if (stamp === epoch) proxyPending.value = false;
  }
}

async function testConnection() {
  if (testing.value || proxyPending.value || disabled) return;
  const stamp = ++epoch;
  testing.value = true;
  report.value = "";
  failure.value = false;
  try {
    const result = await post<{ ok: boolean; latency_ms?: number; model_count?: number; error?: string | null }>(`/providers/${provider.id}/test`, {});
    if (stamp !== epoch) return;
    if (!result.ok) {
      failure.value = true;
      report.value = result.error || "连接测试失败，请核对地址、Key 或登录状态。";
      return;
    }
    const lat = Number.isFinite(result.latency_ms) ? ` · ${result.latency_ms} ms` : "";
    const count = typeof result.model_count === "number" ? ` · 发现 ${result.model_count} 个模型` : "";
    report.value = `连接正常${lat}${count}`;
  } catch (err) {
    if (stamp === epoch) {
      failure.value = true;
      report.value = String(err || "无法完成连接测试，请检查配置。");
    }
  } finally {
    if (stamp === epoch) testing.value = false;
  }
}
</script>

<template>
  <div class="models-inline-row">
    <NButton v-if="mode === 'full' && !isOAuth" size="small" :disabled="disabled || proxyPending" :loading="testing" @click="testConnection">
      测试连接
    </NButton>
    <NButton size="small" :quaternary="mode === 'full' && !isOAuth" :disabled="disabled || testing" :loading="proxyPending" @click="testProxy">
      {{ mode === "proxy" ? "测试该配置" : "测试网络" }}
    </NButton>
    <small v-if="report" :class="failure ? 'models-err' : 'models-hint'" :role="failure ? 'alert' : 'status'">{{ report }}</small>
    <small v-else class="models-hint">{{ mode === "proxy" ? "仅探测网络连通性，不消耗额度。" : isOAuth ? "探测账号端点可达性；实际对话与额度请在账号卡片操作。" : "使用已保存的凭据验证端点与鉴权。" }}</small>
  </div>
</template>
