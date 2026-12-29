<script setup lang="ts">
/**
 * plan-pet-realtime-1：新版桌宠窗口主组件（固定 384×520 窗口 + 窗口内动画）。
 */
import { computed, ref } from "vue";
import { NConfigProvider, darkTheme, dateZhCN, zhCN } from "naive-ui";
import type { petApi } from "../../../../client/src/pet/petApi";
import { FRAME_W, FRAME_H } from "../../../../client/src/pet/petAnim";
import { usePet } from "../../native/usePet";
import PetDetailPanel from "./PetDetailPanel.vue";
import PetStatusCapsule from "./PetStatusCapsule.vue";
import { PetIcon } from "./petIcons";

const { bridge } = defineProps<{ bridge: NonNullable<ReturnType<typeof petApi>> }>();
const canvas = ref<HTMLCanvasElement | null>(null);
const {
  pref, cards, activeCards, primaryId, primaryLive, recent, aggregate, activeAggregate,
  show, menu, menuAt, petHover, drag, reordering, scale, floatCollapsed,
  showBlocks, maxShown, selected, now, failed, petName, status, isDark, stopping,
  begin, end, openMenu, focus, stop, noteFor, toggleFloat, reorderBlocks, hideTemporarily, openSettings,
} = usePet(bridge, canvas);

const naiveTheme = computed(() => (isDark.value ? darkTheme : null));
const petW = computed(() => Math.round(96 * scale.value));
const petH = computed(() => Math.round(104 * scale.value));
const badgeClass = computed(() =>
  activeAggregate.value.status === "waiting"
    ? "pet-badge-waiting"
    : aggregate.value.status === "failed" && activeAggregate.value.total === 0
      ? "pet-badge-failed"
      : ""
);

const ResizeIcon = () => PetIcon.resize(13);
const ChevronIcon = () => PetIcon.chevron(12);
const HideIcon = () => PetIcon.hide(13);
const SettingsIcon = () => PetIcon.settings(13);
</script>

<template>
  <NConfigProvider :theme="naiveTheme" :locale="zhCN" :date-locale="dateZhCN" abstract>
    <div
      data-native-pet="vue"
      class="pet-root"
      :class="[
        show ? 'is-expanded' : showBlocks ? 'is-capsule' : 'is-collapsed',
        { 'is-pet-hover': petHover, 'is-dragging': drag },
      ]"
      :style="{ '--pet-w': petW + 'px', '--pet-h': petH + 'px' }"
    >
      <div
        v-if="showBlocks"
        class="pet-blocks-wrap is-open"
        :class="pref?.blockTheme === 'light' ? 'is-light' : 'is-dark'"
      >
        <PetStatusCapsule
          :cards="activeCards"
          :live="primaryLive"
          :primary-id="primaryId"
          :limit="maxShown"
          :stopping="stopping"
          :stop-note-for="noteFor"
          @focus="focus"
          @stop="stop"
          @reorder="reorderBlocks"
          @drag-active="v => (reordering = v)"
        />
      </div>

      <div class="pet-panel-wrap" :class="{ 'is-open': show }">
        <PetDetailPanel
          v-if="show"
          :cards="cards"
          :aggregate="aggregate"
          :recent="recent"
          :primary-id="primaryId"
          :primary-live="primaryLive"
          :selected="selected"
          :now="now"
          :status="status"
          :stopping="stopping"
          :stop-note-for="noteFor"
          @select="id => (selected = id)"
          @focus="focus"
          @stop="stop"
          @hide="hideTemporarily"
          @settings="openSettings"
          @close="show = false; selected = null"
        />
      </div>

      <div class="pet-body">
        <div
          class="pet-anchor"
          :class="{ 'is-dragging': drag }"
          @pointerdown="begin($event)"
          @pointerup="end()"
          @pointercancel="end(true)"
          @lostpointercapture="end(true)"
          @contextmenu.prevent="openMenu($event)"
        >
          <span
            v-if="pref?.showBadge && activeAggregate.total > 1"
            class="pet-badge"
            :class="badgeClass"
          >{{ activeAggregate.total }}</span>
          <canvas
            ref="canvas"
            class="pet-sprite"
            :width="FRAME_W"
            :height="FRAME_H"
            :style="{ width: petW + 'px', height: petH + 'px' }"
            role="img"
            :aria-label="petName"
          />
          <button
            v-if="failed"
            type="button"
            class="pet-fallback-btn"
            @pointerdown.stop
            @click="openSettings"
          >
            <SettingsIcon /><span>选择桌宠</span>
          </button>
          <button
            type="button"
            class="pet-resize"
            aria-label="拖拽调整宠物大小"
            @pointerdown="begin($event, true)"
            @pointermove.stop
            @pointerup.stop="end()"
            @pointercancel.stop="end(true)"
          >
            <ResizeIcon />
          </button>
        </div>
      </div>

      <button
        type="button"
        class="pet-handle"
        :class="{ 'is-collapsed': floatCollapsed }"
        :aria-label="floatCollapsed ? '显示任务浮窗' : '折叠任务浮窗'"
        @click="toggleFloat"
      >
        <ChevronIcon />
      </button>

      <div
        v-if="menu"
        class="pet-menu"
        role="menu"
        :style="{ left: menuAt.x + 'px', top: menuAt.y + 'px' }"
      >
        <button type="button" class="pet-menu-item" role="menuitem" @click="hideTemporarily">
          <HideIcon /><span>隐藏宠物</span>
        </button>
        <button type="button" class="pet-menu-item" role="menuitem" @click="openSettings">
          <SettingsIcon /><span>桌宠设置</span>
        </button>
      </div>
    </div>
  </NConfigProvider>
</template>

<style scoped>
.pet-menu { line-height: 1.4; }
.pet-menu-item { display: flex; align-items: center; gap: 8px; line-height: 1.2; }
.pet-fallback-btn {
  position: absolute;
  left: 50%;
  top: 50%;
  transform: translate(-50%, -50%);
  white-space: nowrap;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 5px 10px;
  border: 1px solid var(--color-border);
  border-radius: 999px;
  background: var(--bg-panel, #1e293b);
  color: var(--color-foreground, #f8fafc);
  font: inherit;
  font-size: 12px;
  cursor: pointer;
}
.pet-sprite { pointer-events: none; }
</style>
