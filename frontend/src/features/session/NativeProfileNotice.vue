<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { NButton, NPopover } from "naive-ui";
import { unavailable } from "../../native/profile";
import type { NativeScope } from "../../native/scope";
import Glyph from "../../design/atoms/Glyph.vue";

const { scope } = defineProps<{ scope: NativeScope }>();
const en = computed(() => scope.language === "en");
const isRelease = computed(() => scope.profile?.release === true);
const blocked = computed(() => unavailable(scope, scope.modelId));
const gitMissing = computed(() => !!scope.profile && !scope.profile.git);
const flags = computed(() => [
  blocked.value ? (en.value ? "No model access" : "模型不可用") : "",
  gitMissing.value ? (en.value ? "Git not enabled" : "Git 未启用") : "",
].filter(Boolean));
const summaryLabel = computed(() =>
  isRelease.value
    ? (flags.value.join(" · ") || (en.value ? "Workspace status" : "工作区提示"))
    : (en.value ? "Separate workspace" : "独立工作区") + (flags.value.length ? " · " + flags.value.join(" · ") : "")
);

const open = ref(false);
const triggerRef = ref<HTMLButtonElement | null>(null);
const WARNING_PATH = "M10 4q2-3 4 0l8 14q1.2 2.5-2 2.5H4q-3.2 0-2-2.5ZM12 9v4m0 4v.1";
const INFO_PATH = "M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM11 11h1v6m0-10v.1";
const CLOSE_PATH = "M5 5l14 14M19 5 5 19";

function close(restoreFocus = false) {
  open.value = false;
  if (restoreFocus) {
    void nextTick(() => {
      if (triggerRef.value?.isConnected) triggerRef.value.focus({ preventScroll: true });
    });
  }
}

function toggle() {
  open.value = !open.value;
}

function onClickOutside(e: MouseEvent) {
  if (e.target instanceof Node && triggerRef.value?.contains(e.target)) return;
  close(false);
}

function onKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    close(true);
  }
}

function openModels() {
  close(false);
  scope.openSettings("models");
}

watch(open, (shown) => {
  if (shown) document.addEventListener("keydown", onKeydown, true);
  else document.removeEventListener("keydown", onKeydown, true);
}, { flush: "sync" });

watch(() => [scope.route, scope.sessionId, scope.projectId], () => close(false), { flush: "sync" });

onBeforeUnmount(() => {
  document.removeEventListener("keydown", onKeydown, true);
});
</script>

<template>
  <!-- plan-20261219-composer-parity：将大块隔离/模型/Git 诊断从输入卡内部移到卡外紧凑徽标+不透明浮层，不吞掉真实错误。 -->
  <NPopover
    v-if="scope.profile"
    :show="open"
    trigger="manual"
    placement="top-end"
    :show-arrow="false"
    raw
    :on-clickoutside="onClickOutside"
  >
    <template #trigger>
      <button
        ref="triggerRef"
        type="button"
        class="native-profile-pill"
        :class="{ 'is-warn': !!blocked }"
        aria-haspopup="dialog"
        :aria-expanded="open"
        :aria-label="blocked ? summaryLabel + ' — ' + blocked : summaryLabel"
        @click="toggle"
      >
        <Glyph :path="blocked ? WARNING_PATH : INFO_PATH" :size="13" />
        <span class="native-profile-pill-text">{{ summaryLabel }}</span>
      </button>
    </template>
    <section
      class="native-profile-pop"
      role="dialog"
      :aria-label="en ? 'Workspace status' : '工作区状态'"
    >
      <div class="native-profile-pop-head">
        <strong>{{ isRelease ? (en ? "Model & workspace status" : "模型与工作区状态") : (en ? "Separate workspace" : "独立工作区") }}</strong>
        <button
          type="button"
          class="native-profile-pop-close"
          :aria-label="en ? 'Close' : '关闭'"
          @click="close(true)"
        >
          <Glyph :path="CLOSE_PATH" :size="13" />
        </button>
      </div>
      <div class="native-profile-pop-body">
        <div v-if="!isRelease">
          {{ en
            ? "This preview uses a separate database. Your previous workspace is untouched."
            : "这里使用独立数据库，不会读取或覆盖旧版会话。" }}
        </div>
        <div v-if="blocked" class="native-profile-pop-row is-error" role="alert">
          <Glyph :path="WARNING_PATH" :size="14" />
          <span>{{ blocked }}</span>
        </div>
        <div v-if="gitMissing" class="native-profile-pop-row">
          <Glyph :path="INFO_PATH" :size="14" />
          <span>{{ en ? "The desktop host has no verified Git installation." : "当前桌面端未配置已验证的 Git。" }}</span>
        </div>
        <div v-if="blocked" class="native-profile-pop-actions">
          <NButton size="tiny" quaternary @click="openModels">
            {{ en ? "Model settings" : "前往模型设置" }}
          </NButton>
        </div>
      </div>
    </section>
  </NPopover>
</template>
