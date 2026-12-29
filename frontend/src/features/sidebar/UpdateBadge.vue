<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { NTooltip } from "naive-ui";
import { getUpdatesPort, type UpdateBridgeState } from "../../ports/hostPort";

const props = defineProps<{ en?: boolean }>();

const status = ref<UpdateBridgeState | null>(null);
const updates = getUpdatesPort();
let stopListen: (() => void) | undefined;
let alive = true;

onMounted(() => {
  void updates.getState().then(next => {
    if (alive && next && typeof next === "object") status.value = next;
  });
  stopListen = updates.onStatus(next => {
    if (next && typeof next === "object") status.value = next;
  });
});

onBeforeUnmount(() => {
  alive = false;
  stopListen?.();
});

const visible = computed(() => {
  const s = status.value?.state;
  return s === "available" || s === "downloading" || s === "downloaded";
});

const percent = computed(() => Math.max(0, Math.min(100, Math.round(status.value?.percent ?? 0))));
const phase = computed(() => status.value?.phase ?? "downloading");
const version = computed(() => status.value?.version ?? "");

const dlLabel = computed(() => {
  if (phase.value === "connecting") return props.en ? "Link…" : "连接中";
  if (phase.value === "waiting") return props.en ? "Wait…" : "等待中";
  if (phase.value === "retrying") return props.en ? "Retry…" : "重试中";
  if (phase.value === "verifying") return props.en ? "Check…" : "校验中";
  return `${percent.value}%`;
});

const dlTip = computed(() => {
  if (phase.value === "connecting") return props.en ? "Connecting to update source…" : "正在连接更新源…";
  if (phase.value === "waiting") return props.en ? "Waiting for network…" : "网络波动，等待继续下载…";
  if (phase.value === "retrying") return props.en ? "Retrying update download…" : "正在重试下载更新…";
  if (phase.value === "verifying") return props.en ? "Verifying update package…" : "正在校验安装包…";
  return props.en ? `Downloading update ${percent.value}%` : `正在下载更新 ${percent.value}%`;
});

const ready = computed(() => status.value?.state === "downloaded");
const actionTip = computed(() => {
  if (ready.value) return props.en ? `Restart to install v${version.value}` : `更新 v${version.value} 已就绪，点击重启安装`;
  return props.en ? `Download update v${version.value}` : `发现新版本 v${version.value}，点击下载`;
});

function trigger() {
  void (ready.value ? updates.install() : updates.download());
}
</script>

<template>
  <template v-if="visible">
    <NTooltip v-if="status?.state === 'downloading'" trigger="hover" placement="top">
      <template #trigger>
        <span
          class="sb-upd is-downloading"
          role="progressbar"
          :aria-valuemin="0"
          :aria-valuemax="100"
          :aria-valuenow="phase === 'connecting' ? undefined : percent"
          :aria-label="dlTip"
          :style="{ '--p': `${percent}%` }"
        >
          <span v-if="phase === 'connecting'" class="sb-upd-spin" aria-hidden="true" />
          <span class="sb-upd-label">{{ dlLabel }}</span>
        </span>
      </template>
      {{ dlTip }}
    </NTooltip>

    <NTooltip v-else trigger="hover" placement="top">
      <template #trigger>
        <button
          type="button"
          class="sb-upd"
          :class="ready ? 'is-ready' : 'is-available'"
          :aria-label="actionTip"
          @click="trigger"
        >
          <svg v-if="ready" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M21 12a9 9 0 1 1-2.64-6.36" /><path d="M21 3v6h-6" />
          </svg>
          <svg v-else width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <path d="M12 5v14" /><path d="m19 12-7 7-7-7" />
          </svg>
          <span class="sb-upd-label">{{ ready ? (en ? "Restart" : "重启") : (en ? "Update" : "更新") }}</span>
        </button>
      </template>
      {{ actionTip }}
    </NTooltip>
  </template>
</template>

<style scoped>
/* plan-20261219-full-parity：固定 64×26 胶囊槽位，与旧版 update.css 一致，三态切换不抖动布局。 */
.sb-upd {
  position: relative;
  isolation: isolate;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  flex-shrink: 0;
  width: 64px;
  height: 26px;
  margin-inline-start: 4px;
  padding: 0;
  border: none;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  cursor: pointer;
  transition: background-color var(--dur-2) var(--ease-standard), color var(--dur-2) var(--ease-standard);
}
.sb-upd svg { display: block; flex-shrink: 0; }
.sb-upd-label { white-space: nowrap; }
.sb-upd.is-available {
  background: var(--upd-soft, var(--accent-soft, var(--bg-active)));
  color: var(--upd-ink, var(--accent, var(--text-1)));
}
.sb-upd.is-available:hover {
  background: var(--upd-soft-2, var(--bg-hover));
}
.sb-upd.is-downloading {
  background: var(--upd-soft, var(--bg-active));
  color: var(--upd-ink, var(--text-1));
  cursor: default;
}
.sb-upd.is-downloading::before {
  content: "";
  position: absolute;
  inset: 0 auto 0 0;
  z-index: -1;
  width: var(--p, 0%);
  background: var(--upd-fill, var(--accent-soft, var(--bg-hover)));
  transition: width var(--dur-4) var(--ease-out);
}
.sb-upd.is-ready {
  background: var(--upd-brand, var(--accent));
  color: #fff;
}
.sb-upd.is-ready:hover {
  background: color-mix(in oklab, var(--upd-brand, var(--accent)) 88%, #000);
}
.sb-upd-spin {
  width: 11px;
  height: 11px;
  border: 1.8px solid currentColor;
  border-top-color: transparent;
  border-radius: 999px;
  animation: sb-upd-spin var(--dur-spin, 900ms) linear infinite;
}
@keyframes sb-upd-spin { to { transform: rotate(360deg); } }
</style>
