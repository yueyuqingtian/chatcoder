<script setup lang="ts">
/**
 * plan-r0108-10：电脑操控推荐本地快模型卡片（对齐语音模型管理体验）。
 * 内置 3 档官方 Qwen3-VL GGUF + llama.cpp 运行库，支持自动下载、断点暂停/继续/取消、启用/停用、停止释放显存与删除。
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { NButton, NTooltip } from "naive-ui";
import Glyph from "../../design/atoms/Glyph.vue";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";
import { desktopModelsApi, type DesktopModelsStatus } from "../../core/desktopModelsApi";

defineOptions({ name: "DesktopFastModels" });
const props = defineProps<{ en: boolean; disabled?: boolean }>();

const status = ref<DesktopModelsStatus | null>(null);
const busy = ref(false);
const errMsg = ref("");
let pollTimer: number | undefined;

const downloading = computed(() => Boolean(status.value?.download?.active));
const paused = computed(() => Boolean(status.value?.download?.paused));
const downloadPct = computed(() => Math.max(0, Math.min(100, Number(status.value?.download?.percent ?? 0))));
const server = computed(() => status.value?.server);

const downloadText = computed(() => {
  const d = status.value?.download;
  if (!d) return "";
  const speedMb = d.speed_bps ? (d.speed_bps / 1048576).toFixed(1) : "";
  const gotGb = (d.downloaded_bytes / 1073741824).toFixed(2);
  const totGb = d.total_bytes ? (d.total_bytes / 1073741824).toFixed(2) : "";
  const parts = [d.stage || (props.en ? "Downloading…" : "下载中…")];
  if (totGb) parts.push(`${gotGb} / ${totGb} GB (${downloadPct.value}%)`);
  if (speedMb && d.active) parts.push(`${speedMb} MB/s`);
  return parts.join(" · ");
});

function formatSize(mb: number): string {
  return mb >= 1024 ? `约 ${(mb / 1024).toFixed(1)} GB` : `约 ${mb} MB`;
}

function stopPoll() {
  if (pollTimer !== undefined) {
    window.clearInterval(pollTimer);
    pollTimer = undefined;
  }
}

function ensurePoll() {
  if (pollTimer !== undefined) return;
  pollTimer = window.setInterval(() => {
    void refresh(true);
  }, 700);
}

async function refresh(silent = false) {
  try {
    const res = await desktopModelsApi.status();
    status.value = res;
    if (!silent) errMsg.value = res.download?.error || res.server?.error || "";
    if (res.download?.active || res.server?.starting) ensurePoll();
    else stopPoll();
  } catch (e) {
    if (!silent) errMsg.value = e instanceof Error ? e.message : "读取本地快模型状态失败";
    stopPoll();
  }
}

async function startOrResume(tier: string) {
  if (busy.value) return;
  busy.value = true;
  errMsg.value = "";
  try {
    status.value = await desktopModelsApi.download(tier);
    ensurePoll();
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "启动下载失败";
  } finally {
    busy.value = false;
  }
}

async function stopDownload(mode: "pause" | "cancel") {
  if (busy.value) return;
  busy.value = true;
  try {
    status.value = await desktopModelsApi.cancel(mode);
    if (mode === "cancel") errMsg.value = "";
    ensurePoll();
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "操作失败";
  } finally {
    busy.value = false;
  }
}

async function selectTier(tier: string) {
  if (busy.value) return;
  busy.value = true;
  errMsg.value = "";
  try {
    status.value = await desktopModelsApi.select(tier);
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "切换快模型失败";
  } finally {
    busy.value = false;
  }
}

async function stopServer() {
  if (busy.value) return;
  busy.value = true;
  try {
    status.value = await desktopModelsApi.stop();
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "停止服务失败";
  } finally {
    busy.value = false;
  }
}

async function removeTier(tier: string) {
  if (busy.value) return;
  busy.value = true;
  errMsg.value = "";
  try {
    status.value = await desktopModelsApi.remove(tier);
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "删除模型失败";
  } finally {
    busy.value = false;
  }
}

onMounted(() => void refresh());
onBeforeUnmount(() => stopPoll());
</script>

<template>
  <section class="ui-card is-flush dfm-card" :class="{ 'is-disabled': disabled }">
    <div class="ui-card-row">
      <div class="ui-card-row-info">
        <div class="ui-card-row-title dfm-title">
          <span>{{ en ? "Recommended local fast models" : "推荐本地高速操控模型（免配置自动下载）" }}</span>
          <span v-if="server?.running" class="dfm-pill is-active">
            {{ en ? `Running · :${server.port}` : `运行中 · 127.0.0.1:${server.port}${server.cpu_fallback ? " (CPU)" : ""}` }}
          </span>
          <span v-else-if="server?.starting" class="dfm-pill is-rec">{{ en ? "Starting…" : "正在启动…" }}</span>
          <span v-else-if="status?.active" class="dfm-pill">{{ en ? "Ready (on demand)" : "已启用（操控时自动启动）" }}</span>
        </div>
        <div class="ui-card-row-desc">
          {{ en
            ? "Auto-downloads llama.cpp runtime (Vulkan/CPU) and official Qwen3-VL GGUF models; runs locally on 127.0.0.1 for fast clicks/typing while planning stays on your session model."
            : "内置官方 Qwen3-VL 多模态模型与 llama.cpp 运行库（首次共享下载约 30 MB）；启用后在连续点选/填表步骤自动按需启动，规划与异常仍由主模型负责。" }}
        </div>
      </div>
      <div class="ui-card-row-control dfm-actions">
        <NButton v-if="server?.running" size="small" :disabled="busy" @click="void stopServer()">
          {{ en ? "Stop" : "释放显存" }}
        </NButton>
        <NButton v-if="status?.active" size="small" quaternary :disabled="busy" @click="void selectTier('')">
          {{ en ? "Disable" : "停用" }}
        </NButton>
      </div>
    </div>

    <div v-if="errMsg" class="ui-card-row dfm-err-row" role="alert">
      <div class="dfm-err-text">{{ errMsg }}</div>
    </div>

    <div v-if="downloading || paused" class="ui-card-row dfm-dl-row">
      <div class="dfm-dl-head">
        <span class="dfm-dl-label">{{ downloadText }}</span>
        <div class="dfm-actions">
          <NButton v-if="downloading" size="tiny" :disabled="busy" @click="void stopDownload('pause')">暂停</NButton>
          <NButton v-else-if="paused && status?.download?.tier" size="tiny" type="primary" :disabled="busy" @click="void startOrResume(status.download.tier)">继续下载</NButton>
          <NButton size="tiny" quaternary :disabled="busy" @click="void stopDownload('cancel')">取消</NButton>
        </div>
      </div>
      <div class="dfm-dl-bar" role="progressbar" :aria-valuenow="downloadPct" aria-valuemin="0" aria-valuemax="100">
        <div class="dfm-dl-fill" :style="{ width: `${downloadPct}%` }" />
      </div>
    </div>

    <div v-for="tier in (status?.tiers ?? [])" :key="tier.id" class="ui-card-row">
      <div class="ui-card-row-info">
        <div class="ui-card-row-title dfm-title">
          <span>{{ tier.label }}</span>
          <span v-if="tier.recommended" class="dfm-pill is-rec">推荐</span>
          <span class="dfm-pill">{{ formatSize(tier.size_mb) }}</span>
          <span class="dfm-pill">{{ tier.hw_hint }}</span>
          <span v-if="tier.running" class="dfm-pill is-active">运行中</span>
          <span v-else-if="tier.active" class="dfm-pill is-active">已启用</span>
          <span v-else-if="tier.installed" class="dfm-pill">已下载</span>
        </div>
        <div class="ui-card-row-desc">{{ tier.desc }}</div>
      </div>
      <div class="ui-card-row-control dfm-actions">
        <template v-if="tier.installed">
          <NButton
            size="small"
            :type="tier.active ? 'primary' : 'default'"
            :disabled="busy || disabled || tier.active"
            @click="void selectTier(tier.id)"
          >
            {{ tier.active ? "已启用" : "启用" }}
          </NButton>
          <NTooltip :delay="350">
            <template #trigger>
              <button
                type="button"
                class="btn btn-ghost btn-sm btn-icon-only"
                :disabled="busy"
                aria-label="删除本地快模型"
                @click="void removeTier(tier.id)"
              >
                <Glyph :path="GLYPHS.delete" :size="14" />
              </button>
            </template>
            删除该本地模型文件
          </NTooltip>
        </template>
        <NButton
          v-else
          size="small"
          :type="tier.recommended ? 'primary' : 'default'"
          :disabled="busy || disabled || (status && !status.platform_supported) || (downloading && status?.download?.tier !== tier.id)"
          @click="void startOrResume(tier.id)"
        >
          {{ paused && status?.download?.tier === tier.id ? "继续下载" : (downloading && status?.download?.tier === tier.id ? `${downloadPct}%` : "下载并启用") }}
        </NButton>
      </div>
    </div>
  </section>
</template>

<style scoped>
.dfm-card.is-disabled { opacity: .6; }
.dfm-title { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.dfm-actions { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.dfm-pill {
  font-size: 11px; font-weight: 500; line-height: 1.3; padding: 1px 7px; border-radius: 999px;
  background: var(--bg-hover); color: var(--text-2); border: 1px solid var(--border);
}
.dfm-pill.is-rec { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 42%, transparent); background: color-mix(in srgb, var(--accent) 10%, transparent); }
.dfm-pill.is-active { color: #16a34a; border-color: color-mix(in srgb, #16a34a 40%, transparent); background: color-mix(in srgb, #16a34a 10%, transparent); }
.dfm-err-row { padding-top: 8px; padding-bottom: 8px; }
.dfm-err-text { font-size: 12px; line-height: 1.5; color: var(--error); }
.dfm-dl-row { flex-direction: column; align-items: stretch; gap: 8px; }
.dfm-dl-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.dfm-dl-label { font-size: 12px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.dfm-dl-bar { width: 100%; height: 6px; border-radius: 999px; background: var(--bg-hover); overflow: hidden; }
.dfm-dl-fill { height: 100%; border-radius: 999px; background: var(--accent); transition: width 180ms ease; }
</style>
