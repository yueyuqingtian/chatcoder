<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { NButton, NCollapseTransition, NInput, NModal, NSwitch } from "naive-ui";
import {
  onOpenVoiceModels,
  voiceApi,
  type VoiceModelTier,
  type VoiceSttStatus,
} from "../../core/voiceApi";
import { setTtsEnabled, ttsEnabled } from "../../core/voiceTts";

const emit = defineEmits<{ (e: "notify", text: string): void }>();

const open = ref(false);
const loading = ref(false);
const busy = ref(false);
const status = ref<VoiceSttStatus | null>(null);
const selectedTier = ref("x-asr-streaming");
const cloudOpen = ref(false);
const cloudUrl = ref("");
const cloudKey = ref("");
const cloudModel = ref("whisper-1");
const errMsg = ref("");
let pollTimer = 0;
let pendingAutoStart: (() => void) | undefined;

const downloading = computed(() => !!status.value?.download?.active);
const paused = computed(() => !downloading.value && !!status.value?.download?.paused && !!status.value?.download?.tier);
const downloadPct = computed(() => {
  const d = status.value?.download;
  const raw = d?.percent ?? d?.pct ?? 0;
  return Math.max(0, Math.min(100, raw));
});
function formatSpeed(bps?: number) {
  if (!bps || bps <= 0) return "";
  if (bps >= 1048576) return ` · ${(bps / 1048576).toFixed(1)} MB/s`;
  return ` · ${Math.max(1, Math.round(bps / 1024))} KB/s`;
}
const downloadLabel = computed(() => {
  const d = status.value?.download;
  if (!d?.active && !d?.paused) return "";
  const stage = d.stage || (d.paused ? "已暂停" : "下载中");
  const got = d.downloaded_bytes ?? d.downloaded ?? 0;
  const tot = d.total_bytes ?? d.total ?? 0;
  const mb = (got / 1048576).toFixed(1);
  const total = tot > 0 ? ` / ${(tot / 1048576).toFixed(1)} MB` : " MB";
  const speed = d.active ? formatSpeed(d.speed_bps) : "";
  return `${stage} · ${downloadPct.value}%（${mb}${total}）${speed}`;
});
function tierTitle(t: VoiceModelTier) {
  return t.name || t.label || t.id;
}
function tierDesc(t: VoiceModelTier) {
  return t.tagline || t.desc || "";
}

function stopPolling() {
  if (pollTimer) {
    window.clearInterval(pollTimer);
    pollTimer = 0;
  }
}

async function refresh(silent = false) {
  if (!silent) loading.value = true;
  try {
    const data = await voiceApi.status();
    const wasDownloading = !!status.value?.download?.active;
    status.value = data;
    if (!cloudUrl.value && data.cloud_url) cloudUrl.value = data.cloud_url;
    if (data.cloud_model) cloudModel.value = data.cloud_model;
    if (data.active && data.tiers.some((t) => t.id === data.active)) {
      selectedTier.value = data.active;
    }
    if (data.download?.error) errMsg.value = data.download.error;
    if (data.download?.active) {
      if (!pollTimer) pollTimer = window.setInterval(() => void refresh(true), 600);
    } else {
      stopPolling();
      if (wasDownloading && !data.download?.error && data.ready) {
        emit("notify", "语音转文字模型已下载并启用");
        if (pendingAutoStart) {
          const cb = pendingAutoStart;
          pendingAutoStart = undefined;
          open.value = false;
          window.setTimeout(cb, 120);
        }
      }
    }
  } catch (e) {
    if (!silent) errMsg.value = e instanceof Error ? e.message : "读取语音模型状态失败";
  } finally {
    if (!silent) loading.value = false;
  }
}

async function pauseOrCancelDownload(mode: "pause" | "cancel") {
  errMsg.value = "";
  busy.value = true;
  try {
    const data = await voiceApi.cancelDownload(mode);
    status.value = data;
    if (!data.download?.active) stopPolling();
    emit("notify", mode === "pause" ? "已暂停下载（已保留断点，随时可继续）" : "已取消下载并清理临时文件");
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "操作失败";
  } finally {
    busy.value = false;
  }
}

async function resumeDownload() {
  const tierId = status.value?.download?.tier || selectedTier.value;
  const found = status.value?.tiers.find((t) => t.id === tierId);
  if (found) await downloadAndUse(found);
}

async function downloadAndUse(tier: VoiceModelTier) {
  errMsg.value = "";
  selectedTier.value = tier.id;
  if (tier.installed) {
    busy.value = true;
    try {
      await voiceApi.selectEngine({ active: tier.id });
      await refresh(true);
      emit("notify", `已切换语音模型：${tierTitle(tier)}`);
      if (pendingAutoStart) {
        const cb = pendingAutoStart;
        pendingAutoStart = undefined;
        open.value = false;
        window.setTimeout(cb, 100);
      }
    } catch (e) {
      errMsg.value = e instanceof Error ? e.message : "切换模型失败";
    } finally {
      busy.value = false;
    }
    return;
  }
  busy.value = true;
  try {
    await voiceApi.startDownload(tier.id);
    await refresh(true);
    if (!pollTimer) pollTimer = window.setInterval(() => void refresh(true), 500);
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "启动下载失败";
  } finally {
    busy.value = false;
  }
}

async function removeTier(tier: VoiceModelTier) {
  errMsg.value = "";
  busy.value = true;
  try {
    await voiceApi.removeModel(tier.id);
    await refresh(true);
    emit("notify", `已移除本地语音模型：${tierTitle(tier)}`);
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "移除模型失败";
  } finally {
    busy.value = false;
  }
}

async function useSystemFallback() {
  errMsg.value = "";
  busy.value = true;
  try {
    await voiceApi.selectEngine({ active: "system" });
    await refresh(true);
    emit("notify", "已启用系统内置语音识别（零下载模式）");
    if (pendingAutoStart) {
      const cb = pendingAutoStart;
      pendingAutoStart = undefined;
      open.value = false;
      window.setTimeout(cb, 100);
    }
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "启用系统语音失败";
  } finally {
    busy.value = false;
  }
}

async function saveCloud() {
  errMsg.value = "";
  if (!cloudUrl.value.trim()) {
    errMsg.value = "请填写兼容 OpenAI /audio/transcriptions 的接口地址";
    return;
  }
  busy.value = true;
  try {
    await voiceApi.selectEngine({
      active: "cloud",
      cloud_url: cloudUrl.value.trim(),
      cloud_key: cloudKey.value.trim(),
      cloud_model: cloudModel.value.trim() || "whisper-1",
    });
    await refresh(true);
    emit("notify", "已启用云端语音转文字接口");
    if (pendingAutoStart) {
      const cb = pendingAutoStart;
      pendingAutoStart = undefined;
      open.value = false;
      window.setTimeout(cb, 100);
    }
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "保存云端配置失败";
  } finally {
    busy.value = false;
  }
}

let offOpen = () => {};
onMounted(() => {
  offOpen = onOpenVoiceModels((opts) => {
    pendingAutoStart = opts?.autoStart;
    errMsg.value = "";
    open.value = true;
    void refresh();
  });
});
onBeforeUnmount(() => {
  offOpen();
  stopPolling();
});
</script>

<template>
  <NModal
    v-model:show="open"
    preset="card"
    :bordered="true"
    :mask-closable="true"
    :close-on-esc="true"
    class="vm-modal"
    style="width: min(560px, 92vw); border-radius: var(--r-pop)"
    title="语音转文字与双向播报设置"
  >
    <p class="vm-lead">
      本地轻量神经网络模型<strong>仅用于语音转文字</strong>，安装包默认不内置权重；任务推理、屏幕理解与对话回复仍由你在「模型管理」配置的当前会话大模型执行。
    </p>

    <div v-if="errMsg" class="vm-alert" role="alert">{{ errMsg }}</div>

    <div v-if="downloading || paused" class="vm-progress-card" role="status">
      <div class="vm-progress-head">
        <span>{{ paused ? "下载已暂停（断点已保留）" : "正在自动下载并校验语音引擎与模型" }}</span>
        <strong>{{ downloadPct }}%</strong>
      </div>
      <div class="vm-progress-track">
        <div class="vm-progress-fill" :style="{ width: downloadPct + '%' }" />
      </div>
      <div class="vm-progress-foot">
        <small class="vm-progress-sub">{{ downloadLabel }}</small>
        <div class="vm-progress-ops">
          <NButton v-if="downloading" size="tiny" secondary :disabled="busy" @click="pauseOrCancelDownload('pause')">暂停</NButton>
          <NButton v-if="paused" size="tiny" type="primary" :disabled="busy" @click="resumeDownload">继续下载</NButton>
          <NButton size="tiny" quaternary :disabled="busy" @click="pauseOrCancelDownload('cancel')">取消</NButton>
        </div>
      </div>
    </div>

    <div v-if="loading && !status" class="vm-loading" role="status">正在读取语音引擎状态…</div>

    <div v-else-if="status" class="vm-tier-list">
      <div
        v-for="tier in status.tiers"
        :key="tier.id"
        class="vm-tier-card"
        :class="{ 'is-active': tier.active, 'is-selected': selectedTier === tier.id }"
        @click="selectedTier = tier.id"
      >
        <div class="vm-tier-main">
          <div class="vm-tier-title">
            <strong>{{ tierTitle(tier) }}</strong>
            <span v-if="tier.recommended" class="vm-pill is-accent">推荐</span>
            <span v-if="tier.active" class="vm-pill is-ok">当前启用</span>
            <span v-else-if="tier.installed" class="vm-pill">已下载</span>
            <span class="vm-size">约 {{ tier.size_mb }} MB</span>
          </div>
          <p class="vm-tier-desc">{{ tierDesc(tier) }}</p>
        </div>
        <div class="vm-tier-actions">
          <NButton
            size="small"
            :type="tier.active ? 'default' : 'primary'"
            :disabled="busy || downloading || tier.active"
            @click.stop="downloadAndUse(tier)"
          >
            {{ tier.active ? "已启用" : tier.installed ? "切换使用" : "自动下载并启用" }}
          </NButton>
          <NButton
            v-if="tier.installed"
            size="small"
            quaternary
            :disabled="busy || downloading"
            @click.stop="removeTier(tier)"
          >
            删除
          </NButton>
        </div>
      </div>
    </div>

    <div class="vm-tts-row">
      <div class="vm-tts-info">
        <strong>双向语音播报（AI 回复自动朗读）</strong>
        <small>使用系统自然中文人声播报 AI 回复；当你点击麦克风开口说话时会立刻打断播报。</small>
      </div>
      <NSwitch :value="ttsEnabled" @update:value="v => setTtsEnabled(!!v)" />
    </div>

    <div class="vm-alt-section">
      <div class="vm-alt-row">
        <NButton
          size="small"
          secondary
          :disabled="busy || downloading || status?.active === 'system'"
          @click="useSystemFallback"
        >
          {{ status?.active === "system" ? "当前已用系统内置语音" : "暂不下载，用系统内置基础语音试用" }}
        </NButton>
        <NButton size="small" quaternary @click="cloudOpen = !cloudOpen">
          {{ cloudOpen ? "收起云端语音接口" : "使用云端 OpenAI 兼容接口…" }}
        </NButton>
      </div>
      <NCollapseTransition :show="cloudOpen">
        <div class="vm-cloud-box">
          <NInput v-model:value="cloudUrl" size="small" placeholder="接口地址，如 https://api.openai.com/v1/audio/transcriptions" />
          <div class="vm-cloud-grid">
            <NInput v-model:value="cloudKey" size="small" type="password" show-password-on="click" placeholder="API Key（可选）" />
            <NInput v-model:value="cloudModel" size="small" placeholder="模型名，如 whisper-1" />
          </div>
          <div class="vm-cloud-foot">
            <NButton size="small" type="primary" :disabled="busy || downloading" @click="saveCloud">
              保存并启用云端转写
            </NButton>
          </div>
        </div>
      </NCollapseTransition>
    </div>
  </NModal>
</template>

<style scoped>
.vm-lead {
  margin: 0 0 12px;
  font-size: 13px;
  line-height: 1.55;
  color: var(--text-secondary);
}
.vm-alert {
  margin-bottom: 12px;
  padding: 8px 12px;
  border-radius: var(--r-md);
  background: var(--bg-elevated);
  border: 1px solid var(--danger, #dc2626);
  color: var(--danger, #dc2626);
  font-size: 12px;
  line-height: 1.5;
}
.vm-progress-card {
  margin-bottom: 12px;
  padding: 10px 12px;
  border-radius: var(--r-lg);
  background: var(--bg-elevated);
  border: 1px solid var(--border);
}
.vm-progress-head {
  display: flex;
  justify-content: space-between;
  font-size: 12px;
  margin-bottom: 6px;
}
.vm-progress-track {
  height: 6px;
  border-radius: 999px;
  background: var(--bg-hover);
  overflow: hidden;
}
.vm-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: var(--accent, #2563eb);
  transition: width var(--dur-fast, 160ms) ease;
}
.vm-progress-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-top: 8px;
}
.vm-progress-sub {
  display: block;
  font-size: 11px;
  color: var(--text-muted);
  min-width: 0;
}
.vm-progress-ops {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.vm-loading {
  padding: 18px 0;
  text-align: center;
  font-size: 13px;
  color: var(--text-muted);
}
.vm-tier-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.vm-tier-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 12px 14px;
  border-radius: var(--r-lg);
  background: var(--bg-panel);
  border: 1px solid var(--border);
  cursor: pointer;
  transition: border-color var(--dur-fast, 150ms) ease, background var(--dur-fast, 150ms) ease;
}
.vm-tier-card:hover {
  border-color: var(--border-strong, var(--border));
}
.vm-tier-card.is-active {
  border-color: var(--accent, #2563eb);
  background: var(--bg-elevated);
}
.vm-tier-main {
  min-width: 0;
  flex: 1;
}
.vm-tier-title {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  font-size: 13px;
  line-height: 1.4;
}
.vm-tier-desc {
  margin: 4px 0 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--text-secondary);
}
.vm-pill {
  padding: 1px 7px;
  border-radius: 999px;
  font-size: 11px;
  background: var(--bg-hover);
  color: var(--text-secondary);
}
.vm-pill.is-accent {
  background: color-mix(in srgb, var(--accent, #2563eb) 14%, transparent);
  color: var(--accent, #2563eb);
}
.vm-pill.is-ok {
  background: color-mix(in srgb, var(--success, #16a34a) 15%, transparent);
  color: var(--success, #16a34a);
}
.vm-size {
  font-size: 11px;
  color: var(--text-muted);
}
.vm-tier-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
.vm-tts-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 14px;
  padding: 10px 12px;
  border-radius: var(--r-lg);
  background: var(--bg-panel);
  border: 1px solid var(--border);
}
.vm-tts-info {
  display: flex;
  flex-direction: column;
  gap: 2px;
  font-size: 12.5px;
  line-height: 1.45;
}
.vm-tts-info small {
  color: var(--text-muted);
  font-size: 11.5px;
}
.vm-alt-section {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--border);
}
.vm-alt-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 8px;
}
.vm-cloud-box {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: var(--r-lg);
  background: var(--bg-panel);
  border: 1px solid var(--border);
}
.vm-cloud-grid {
  display: grid;
  grid-template-columns: 1fr 160px;
  gap: 8px;
}
.vm-cloud-foot {
  display: flex;
  justify-content: flex-end;
}
</style>
