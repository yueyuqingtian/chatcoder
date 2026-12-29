<script setup lang="ts">
import DadaMascot from "../../design/DadaMascot.vue";
import { computed, nextTick, onBeforeUnmount, reactive, ref, useId, watch } from "vue";
import { NButton, NPopover, NTag, NTooltip } from "naive-ui";
import { api } from "../../../../client/src/api/client";
import {
  approvals,
  buildNativeModelGroups,
  effortLabel,
  label,
  modelCapabilityLabels,
  modelSelectableState,
  ordinary,
  providerAvatarGlyph,
  providerAvatarHue,
  providerKindLabel,
  type NativeModelGroup,
  type useTurnOptions,
} from "../../native/turnOptions";
import {
  Models,
  StepSlider,
  providers as renderProviders,
  type ModelsView,
  type ProviderChoice,
  type StepSliderStep,
} from "../../composer-menus/Models";
import Glyph from "../../design/atoms/Glyph.vue";
import { computeFloatingZIndex, isTopLayer, placeFloating, pushLayer, removeLayer } from "../../design/floatingPosition";
import "../../composer-menus/floats.css";
import "./model-picker-parity.css";

const props = defineProps<{ model: ReturnType<typeof useTurnOptions>; disabled?: boolean; withModel?: boolean; modeMenu?: () => void; modeOpen?: boolean }>();
const m = props.model;
const { scope, current, saving, values, opened, elevated, fault, efforts, en } = m;

type Kind = "mode" | "approval" | "model" | "effort";
const active = ref<Kind>("mode");
const rootId = "choice-" + useId();
const menu = ref<HTMLElement>();
const mainBoxRef = ref<HTMLElement>();
const provRowRef = ref<HTMLButtonElement>();
const subBoxRef = ref<HTMLElement>();

const browseKey = ref<string | null>(null);
const provOpen = ref(false);
const subSide = ref<"right" | "left">("right");
const subStyle = reactive<Record<string, string>>({
  top: "0px",
  left: "0px",
  zIndex: "2100",
  visibility: "hidden",
});
const dragIdx = ref<number | null>(null);

const credits = ref<Record<number, number | null>>({});
const creditsBusy = ref<Record<number, boolean>>({});
let creditEpoch = 0;
let alive = true;
let anchor: HTMLElement | null = null;
let openTimer: number | null = null;
let closeTimer: number | null = null;
let focusSubAfterMount = false;

const tr = (zh: string, english: string) => (en.value ? english : zh);

const groups = computed<NativeModelGroup[]>(() =>
  buildNativeModelGroups(scope, scope.models, scope.modelId),
);
const activeModel = computed(() => scope.models.find(v => v.id === scope.modelId) ?? null);
const currentGroupKey = computed(() => {
  const cur = activeModel.value;
  if (!cur) return null;
  if (cur.provider_id != null) return "id:" + cur.provider_id;
  return "name:" + (cur.provider_name || tr("独立模型", "Standalone"));
});
const shownGroup = computed<NativeModelGroup | null>(() => {
  const wanted = browseKey.value ?? currentGroupKey.value;
  return groups.value.find(g => g.key === wanted) ?? groups.value[0] ?? null;
});

const committedEffortIdx = computed(() => {
  if (!efforts.value.length) return 0;
  const idx = current.value.effort ? efforts.value.indexOf(current.value.effort) : -1;
  return idx >= 0 ? idx : Math.max(0, efforts.value.length - 1);
});
const shownEffortIdx = computed(() => (dragIdx.value !== null ? dragIdx.value : committedEffortIdx.value));
const shownEffortRaw = computed(() => efforts.value[shownEffortIdx.value] ?? current.value.effort);
const shownEffortText = computed(() => effortLabel(shownEffortRaw.value, en.value));
const effortSteps = computed<StepSliderStep[]>(() =>
  efforts.value.map(value => ({ key: value, label: effortLabel(value, en.value) })),
);
const effortName = computed(() => tr("思考深度", "Reasoning effort"));
const effortHint = computed(() =>
  tr("深度越高，推理越充分、回答越周全，但耗时与用量也更多", "More reasoning can take longer and use more tokens."),
);

const kinds = computed<Kind[]>(() =>
  props.withModel
    ? ["mode", "approval", "model"]
    : efforts.value.length
      ? ["mode", "approval", "effort"]
      : ["mode", "approval"],
);
const title = (k: Kind) =>
  k === "mode" ? tr("任务模式", "Mode")
    : k === "approval" ? tr("操作授权", "Approval")
      : k === "effort" ? tr("思考深度", "Reasoning")
        : tr("模型", "Model");
const name = (k: Kind, value: string) =>
  k === "mode" ? label(ordinary, value, en.value)
    : k === "approval" ? label(approvals, value, en.value)
      : effortLabel(value, en.value);
const short = (k: Kind) => {
  if (k === "model") {
    return activeModel.value?.name
      ?? (groups.value.length ? tr("选择模型", "Select model") : tr("配置模型", "Set up model"));
  }
  if (k === "effort") return shownEffortText.value;
  return name(k, current.value[k]) || tr("模型默认", "Model default");
};
const modelTooltip = computed(() => {
  const cur = activeModel.value;
  const base = cur
    ? (en.value ? "Model: " : "模型：") + (cur.provider_name ? cur.provider_name + "/" : "") + cur.name
    : groups.value.length ? tr("选择模型", "Choose model") : tr("配置模型", "Set up model");
  return efforts.value.length
    ? base + " · " + effortName.value + (en.value ? ": " : "：") + shownEffortText.value
    : base;
});
const group = computed(() =>
  active.value === "mode" ? Object.keys(ordinary)
    : active.value === "approval" ? Object.keys(approvals)
      : efforts.value,
);
const modeIcons:Record<string,string> = {
  agent:"M5.5 7h13q2.5 0 2.5 3v7q0 3-3 3H6q-3 0-3-3v-7q0-3 2.5-3ZM12 7V3h-2M8.5 12v2m7-2v2M10 17h4",
  workflow:"M3 3h7v6H3ZM14 15h7v6h-7ZM6.5 9v6a3 3 0 0 0 3 3H14M14 6h4v5m-2-2 2 2 2-2",
  plan:"M8 4H6q-2 0-2 2v14q0 2 2 2h12q2 0 2-2V6q0-2-2-2h-2M9 2h6v5H9ZM8 12h8m-8 5h5",
  readonly:"M2 12Q12-3 22 12 12 27 2 12ZM15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0Z",
  ask:"M21.5 12a9.5 9.5 0 1 1-19 0 9.5 9.5 0 1 1 19 0ZM9 9a3 3 0 1 1 4.7 2.5Q12 12.6 12 14m0 3v.1", auto:"M14 2 4 14h7l-1 8 10-12h-7Z", full:"M5 12q0-2 2-2h10q2 0 2 2v7q0 2-2 2H7q-2 0-2-2ZM8 10V7a4 4 0 0 1 8-1M12 14v3",
};
const icon = (k: Kind) => k === "mode" ? modeIcons[current.value.mode] ?? modeIcons.agent
  : k === "approval" ? modeIcons[current.value.approval] ?? modeIcons.ask : "M5 9l7 7 7-7";
const pending = computed(() => active.value === "approval" && elevated.value);

const creditsText = (pid: number) => {
  const value = credits.value[pid];
  if (value != null && Number.isFinite(value)) {
    return (en.value ? "Credits " : "积分 ") + value.toLocaleString(en.value ? "en" : "zh-CN", { maximumFractionDigits: 2 });
  }
  return creditsBusy.value[pid] ? tr("刷新中…", "Refreshing…") : tr("积分 --", "Credits --");
};

const modelsView = computed<ModelsView>(() => {
  const cur = shownGroup.value;
  const rows = cur?.models ?? [];
  return {
    title: tr("模型", "Model"),
    count: rows.length,
    selected: rows.findIndex(v => v.id === scope.modelId),
    get(i: number) {
      const model = rows[i];
      const state = modelSelectableState(scope, model);
      return {
        id: model.id,
        name: model.name,
        labels: modelCapabilityLabels(model, en.value),
        disabled: !state.selectable,
        badge: state.badge || undefined,
        reason: state.reason || undefined,
        pick: () => { if (state.selectable) void selectModel(model.id); },
      };
    },
  };
});

const ProviderList = () => {
  const curKey = shownGroup.value?.key;
  const items: ProviderChoice[] = groups.value.map(g => {
    const pid = g.providerId;
    return {
      key: g.key,
      name: g.name,
      current: g.key === curKey,
      kind: providerKindLabel(g, en.value),
      avatar: true,
      hue: providerAvatarHue(g.name),
      glyphText: providerAvatarGlyph(g.name),
      muted: !g.hasSelectable,
      credits: g.workbuddy && pid != null
        ? {
            busy: !!creditsBusy.value[pid],
            label: creditsText(pid),
            refresh: () => void refreshCredits(pid, true),
          }
        : undefined,
      pick: () => pickProvider(g.key),
    };
  });
  return renderProviders(items, en.value);
};

function clearTimers() {
  if (openTimer !== null) { window.clearTimeout(openTimer); openTimer = null; }
  if (closeTimer !== null) { window.clearTimeout(closeTimer); closeTimer = null; }
}

let provLayerId = 0;
let mainLayerId = 0;

function positionSubmenu() {
  const main = mainBoxRef.value;
  const sub = subBoxRef.value;
  if (!main || !sub || !provOpen.value) return;
  const rect = main.getBoundingClientRect();
  const next = placeFloating(
    "right",
    "start",
    6,
    rect,
    rect,
    sub.offsetWidth || 236,
    sub.offsetHeight || 160,
    window.innerWidth,
    window.innerHeight,
    8,
  );
  subSide.value = next.side === "left" ? "left" : "right";
  subStyle.left = `${next.left}px`;
  subStyle.top = `${next.top}px`;
  subStyle.maxHeight = `${next.maxHeight}px`;
  subStyle.zIndex = String(computeFloatingZIndex(main, 2050));
  subStyle.visibility = "visible";
}

function bindViewportSync(on: boolean) {
  if (on) {
    window.addEventListener("resize", positionSubmenu);
    window.addEventListener("scroll", positionSubmenu, true);
  } else {
    window.removeEventListener("resize", positionSubmenu);
    window.removeEventListener("scroll", positionSubmenu, true);
  }
}

function hoverProv() {
  if (closeTimer !== null) { window.clearTimeout(closeTimer); closeTimer = null; }
  if (provOpen.value || openTimer !== null) return;
  openTimer = window.setTimeout(() => {
    openTimer = null;
    if (opened.value && active.value === "model") openProv(false);
  }, 120);
}
function leaveProv() {
  if (openTimer !== null) { window.clearTimeout(openTimer); openTimer = null; }
  if (closeTimer !== null) window.clearTimeout(closeTimer);
  closeTimer = window.setTimeout(() => {
    closeTimer = null;
    provOpen.value = false;
  }, 220);
}
function openProv(byKeyboard: boolean) {
  clearTimers();
  focusSubAfterMount = byKeyboard;
  subStyle.visibility = "hidden";
  provOpen.value = true;
}
function closeProv(refocus: boolean) {
  clearTimers();
  provOpen.value = false;
  if (refocus) void nextTick(() => provRowRef.value?.focus({ preventScroll: true }));
}
function pickProvider(key: string) {
  // 切换正在浏览的供应商分组不会改动当前已选模型。
  browseKey.value = key;
  closeProv(true);
}

async function refreshCredits(providerId: number, force: boolean) {
  if (creditsBusy.value[providerId]) return;
  const ticket = creditEpoch;
  creditsBusy.value = { ...creditsBusy.value, [providerId]: true };
  try {
    const r = await api.workbuddyCredits(providerId, { refresh: force });
    if (!alive || ticket !== creditEpoch) return;
    const vals = r.credentials
      .filter(c => c.logged_in && c.credits != null && Number.isFinite(Number(c.credits)))
      .map(c => Number(c.credits));
    credits.value = {
      ...credits.value,
      [providerId]: vals.length ? vals.reduce((a, b) => a + b, 0) : null,
    };
  } catch {
    // 读取失败保留旧值或 --，绝不伪造余额。
  } finally {
    if (alive && ticket === creditEpoch) {
      creditsBusy.value = { ...creditsBusy.value, [providerId]: false };
    }
  }
}

function loadCachedCredits() {
  const seen = new Set<number>();
  for (const g of groups.value) {
    if (g.workbuddy && g.providerId != null && !seen.has(g.providerId)) {
      seen.add(g.providerId);
      void refreshCredits(g.providerId, false);
    }
  }
}

function bindMainBox(el: unknown) {
  if (el instanceof HTMLElement) {
    mainBoxRef.value = el;
    menu.value = el;
  }
}
function bindSubBox(el: unknown) {
  subBoxRef.value = el instanceof HTMLElement ? el : undefined;
}
function bindProvRow(el: unknown) {
  provRowRef.value = el instanceof HTMLButtonElement ? el : undefined;
}

function focusMenu() {
  void nextTick(() => {
    if (!opened.value) return;
    const root = active.value === "model" ? mainBoxRef.value : menu.value;
    if (!root) return;
    const el = active.value === "model"
      ? root.querySelector<HTMLElement>(".cc-mp-model.is-selected:not(:disabled)")
        ?? root.querySelector<HTMLElement>(".cc-mp-prov-row:not(:disabled)")
        ?? root.querySelector<HTMLElement>("button:enabled")
      : root.querySelector<HTMLElement>("[data-safe],[aria-checked=true]:enabled")
        ?? root.querySelector<HTMLElement>("button:enabled");
    el?.focus({ preventScroll: true });
    el?.scrollIntoView({ block: "nearest" });
  });
}

function open(k: Kind, e: MouseEvent) {
  if (saving.value || props.disabled) return;
  if (opened.value && active.value === k) { m.close(); return; }
  if (k === "model" && !groups.value.length) { scope.openSettings("models"); return; }
  anchor = e.currentTarget as HTMLElement;
  active.value = k;
  browseKey.value = null;
  provOpen.value = false;
  dragIdx.value = null;
  m.open(e);
  if (k === "model") loadCachedCredits();
  focusMenu();
}

function outside(e: MouseEvent) {
  const target = e.target;
  if (target instanceof Node) {
    if (anchor?.contains(target) || mainBoxRef.value?.contains(target) || subBoxRef.value?.contains(target)) {
      return;
    }
  }
  closeProv(false);
  m.close(false);
}

function choose(k: "mode" | "approval", value: string) {
  if (!opened.value || props.disabled || saving.value) return;
  values.value[k] = value;
  if (elevated.value) { m.consent.value = false; focusMenu(); return; }
  void m.apply();
}

function onEffortPreview(index: number) {
  dragIdx.value = index;
}

async function onEffortCommit(index: number) {
  const target = efforts.value[index];
  dragIdx.value = null;
  if (!target || props.disabled || saving.value) return;
  await m.setEffort(target);
}

async function selectModel(id: number) {
  if (props.disabled || saving.value || !opened.value) return;
  const target = scope.models.find(v => v.id === id);
  if (!target || !modelSelectableState(scope, target).selectable) return;
  const button = anchor;
  closeProv(false);
  m.close(false);
  await m.setModel(id);
  await nextTick();
  if (button?.isConnected && !opened.value && document.activeElement === document.body) {
    button.focus({ preventScroll: true });
  }
}

function openSettingsModels() {
  closeProv(false);
  m.close(false);
  scope.openSettings("models");
}

function moveFocus(root: HTMLElement, dir: 1 | -1, selector: string) {
  const items = Array.from(root.querySelectorAll<HTMLElement>(selector))
    .filter(el => !el.hasAttribute("disabled") && el.getAttribute("aria-disabled") !== "true");
  if (!items.length) return;
  const i = items.indexOf(document.activeElement as HTMLElement);
  const next = i < 0 ? (dir > 0 ? 0 : items.length - 1) : (i + dir + items.length) % items.length;
  items[next].focus();
}

function keys(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Escape") {
    if (provOpen.value) {
      if (!isTopLayer(provLayerId)) return;
      e.preventDefault();
      e.stopPropagation();
      closeProv(true);
      return;
    }
    if (!isTopLayer(mainLayerId)) return;
    e.preventDefault();
    e.stopPropagation();
    m.close();
    return;
  }
  if (e.key === "Tab") {
    closeProv(false);
    m.close(false);
    anchor?.focus({ preventScroll: true });
    return;
  }
  if (e.altKey || e.metaKey || e.ctrlKey) return;
  if (provOpen.value && e.target instanceof Node && subBoxRef.value?.contains(e.target)) {
    const back = subSide.value === "left" ? "ArrowRight" : "ArrowLeft";
    if (e.key === back) {
      e.preventDefault();
      e.stopPropagation();
      closeProv(true);
      return;
    }
    if (["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Home" || e.key === "End") {
        const items = Array.from(subBoxRef.value.querySelectorAll<HTMLElement>(".pop-item:not(:disabled)"));
        if (items.length) items[e.key === "Home" ? 0 : items.length - 1].focus();
      } else {
        moveFocus(subBoxRef.value, e.key === "ArrowDown" ? 1 : -1, ".pop-item");
      }
    }
    return;
  }
  if (e.defaultPrevented) return;
  if (active.value === "model" && mainBoxRef.value) {
    if (e.key === "ArrowRight" && e.target === provRowRef.value) {
      e.preventDefault();
      e.stopPropagation();
      openProv(true);
      return;
    }
    if (e.key === "ArrowUp" || e.key === "ArrowDown") {
      e.preventDefault();
      e.stopPropagation();
      moveFocus(mainBoxRef.value, e.key === "ArrowDown" ? 1 : -1, ".pop-item, .ui-step-thumb");
    }
    return;
  }
  if (active.value === "effort" && e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key)) return;
  const rows = Array.from(menu.value?.querySelectorAll<HTMLElement>("button:enabled") ?? []);
  if (!rows.length) return;
  e.preventDefault();
  e.stopPropagation();
  const i = rows.indexOf(e.target as HTMLElement);
  const index = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1
    : i < 0 ? (e.key === "ArrowDown" ? 0 : rows.length - 1)
      : (i + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
  rows[index].focus();
}

watch(provOpen, show => {
  bindViewportSync(show);
  if (!show) {
    if (provLayerId) { removeLayer(provLayerId); provLayerId = 0; }
    return;
  }
  provLayerId = pushLayer(() => closeProv(true));
  void nextTick(() => {
    positionSubmenu();
    if (focusSubAfterMount) {
      focusSubAfterMount = false;
      const box = subBoxRef.value;
      (box?.querySelector<HTMLElement>(".pop-item.is-selected:not(:disabled)")
        ?? box?.querySelector<HTMLElement>(".pop-item:not(:disabled)"))?.focus({ preventScroll: true });
    }
  });
});

watch(opened, show => {
  if (show) {
    mainLayerId = pushLayer(() => m.close());
    document.addEventListener("keydown", keys, true);
  } else {
    document.removeEventListener("keydown", keys, true);
    if (provLayerId) { removeLayer(provLayerId); provLayerId = 0; }
    if (mainLayerId) { removeLayer(mainLayerId); mainLayerId = 0; }
    clearTimers();
    provOpen.value = false;
    browseKey.value = null;
    dragIdx.value = null;
    creditEpoch++;
  }
}, { flush: "sync" });

watch(() => scope.modelId, () => {
  dragIdx.value = null;
});

onBeforeUnmount(() => {
  alive = false;
  creditEpoch++;
  clearTimers();
  bindViewportSync(false);
  document.removeEventListener("keydown", keys, true);
  if (provLayerId) { removeLayer(provLayerId); provLayerId = 0; }
  if (mainLayerId) { removeLayer(mainLayerId); mainLayerId = 0; }
  if (opened.value) m.close(false);
});
</script>

<template>
  <NPopover
    v-for="k in kinds"
    :key="k"
    :show="opened && active === k"
    trigger="manual"
    :placement="k === 'model' ? 'top-end' : 'top-start'"
    :show-arrow="false"
    :on-clickoutside="outside"
    raw
    class="cc-mp-popover-shell"
    :style="{ padding: '0', background: 'transparent', border: 'none', boxShadow: 'none' }"
  >
    <template #trigger>
      <NTooltip v-if="k === 'model'" placement="top" :disabled="opened && active === 'model'">
        <template #trigger>
          <NButton
            quaternary
            size="small"
            :class="['cc-chip', 'cc-model-chip', { 'is-open': opened && active === k }]"
            :aria-label="modelTooltip"
            :aria-haspopup="groups.length ? 'dialog' : undefined"
            :aria-expanded="opened && active === k"
            :aria-controls="opened && active === k ? rootId : undefined"
            :disabled="disabled || saving"
            @click="open(k, $event)"
          >
            <span class="cc-model-name">{{ short(k) }}</span>
            <span v-if="efforts.length" class="cc-model-effort">{{ shownEffortText }}</span>
            <Glyph class="cc-chip-caret" name="down" :size="12" path="m6 9 6 6 6-6" />
          </NButton>
        </template>
        {{ modelTooltip }}
      </NTooltip>
      <NButton
        v-else
        quaternary
        size="small"
        :class="['cc-chip', 'cc-' + k + '-chip', {
          'is-open': (k === 'mode' && modeOpen) || (opened && active === k),
          'is-danger': k === 'approval' && current.approval === 'full',
          'native-option-button': k === 'mode',
        }]"
        :aria-label="title(k) + ' · ' + short(k)"
        aria-haspopup="menu"
        :aria-expanded="k === 'mode' && modeMenu ? modeOpen : opened && active === k"
        :aria-controls="opened && active === k ? rootId : undefined"
        :disabled="disabled || saving"
        @click="k === 'mode' && modeMenu ? modeMenu() : open(k, $event)"
      >
        <Glyph :path="icon(k)" :size="14" />
        <span class="cc-chip-label">{{ short(k) }}</span>
        <Glyph v-if="k === 'approval'" class="cc-chip-caret" name="down" :size="12" path="m6 9 6 6 6-6" />
      </NButton>
    </template>

    <!-- 模型与思考深度合并浮层（1:1 复刻旧版 ModelEffortPicker.tsx） -->
    <div
      v-if="active === k && k === 'model'"
      :id="rootId"
      :ref="bindMainBox"
      :data-turn-menu="k"
      class="cc-model-pop cc-mp-pop"
      role="dialog"
      :aria-label="tr('模型与思考深度', 'Model and reasoning effort')"
    >
      <template v-if="!shownGroup">
        <div class="cc-mp-empty"><DadaMascot :size="36"/>
          <span class="cc-mp-empty-title">{{ tr("暂无可用模型", "No models yet") }}</span>
          <span class="cc-mp-empty-desc">{{ tr("请先在设置中添加供应商与模型", "Add a provider and model in Settings.") }}</span>
        </div>
        <div class="pop-sep" />
        <button type="button" class="pop-item cc-mp-manage" @click="openSettingsModels">
          <span class="pop-item-icon"><Glyph path="M4 6h16M4 12h16M4 18h16M8 4v4M16 10v4M10 16v4" :size="15" /></span>
          <span class="pop-item-title">{{ tr("管理模型", "Manage models") }}</span>
        </button>
      </template>

      <template v-else>
        <div class="cc-mp-prov" @mouseenter="hoverProv" @mouseleave="leaveProv">
          <div class="cc-mp-prov-cell">
            <button
              :ref="bindProvRow"
              type="button"
              :class="['pop-item', 'cc-mp-prov-row', { 'is-hl': provOpen }]"
              aria-haspopup="menu"
              :aria-expanded="provOpen"
              @click="openProv($event.detail === 0)"
              @keydown.right.prevent="openProv(true)"
            >
              <span
                :class="['prov-avatar', { 'is-muted': !shownGroup.hasSelectable }]"
                aria-hidden="true"
                :style="{ width: '20px', height: '20px', fontSize: '9px', '--pa-h': String(providerAvatarHue(shownGroup.name)) }"
              >{{ providerAvatarGlyph(shownGroup.name) }}</span>
              <span class="pop-item-title">{{ shownGroup.name }}</span>
              <NTag v-if="providerKindLabel(shownGroup, en)" size="small" :bordered="false" class="cc-mp-kind-tag">
                {{ providerKindLabel(shownGroup, en) }}
              </NTag>
              <span class="pop-item-end"><Glyph path="m9 18 6-6-6-6" :size="14" /></span>
            </button>
            <NTooltip v-if="shownGroup.workbuddy && shownGroup.providerId != null" placement="top">
              <template #trigger>
                <button
                  type="button"
                  class="cc-mp-credits-btn"
                  :aria-label="tr('刷新积分余额：', 'Refresh credits: ') + shownGroup.name"
                  :disabled="!!creditsBusy[shownGroup.providerId]"
                  @pointerdown.stop
                  @click.prevent.stop="refreshCredits(shownGroup.providerId, true)"
                >
                  <span>{{ creditsText(shownGroup.providerId) }}</span>
                  <Glyph name="scheduled" :size="11" />
                </button>
              </template>
              {{ tr("WorkBuddy 积分余额（点击刷新）", "WorkBuddy credits (click to refresh)") }}
            </NTooltip>
          </div>

          <Teleport to="body">
            <div
              v-if="opened && active === 'model' && provOpen"
              :ref="bindSubBox"
              class="cc-prov-pop cc-mp-submenu"
              :data-side="subSide"
              role="menu"
              :aria-label="tr('选择供应商', 'Choose provider')"
              :style="subStyle"
              @mouseenter="hoverProv"
              @mouseleave="leaveProv"
            >
              <ProviderList />
              <div class="pop-sep" />
              <button type="button" class="pop-item cc-mp-manage" @click="openSettingsModels">
                <span class="pop-item-icon"><Glyph path="M4 6h16M4 12h16M4 18h16M8 4v4M16 10v4M10 16v4" :size="15" /></span>
                <span class="pop-item-title">{{ tr("管理模型", "Manage models") }}</span>
              </button>
            </div>
          </Teleport>
        </div>

        <div class="pop-sep" />
        <div class="pop-label">{{ tr("模型", "Model") }}</div>
        <Models :key="shownGroup.key" :view="modelsView" />
      </template>

      <template v-if="efforts.length">
        <div class="pop-sep" />
        <div class="cc-mp-effort">
          <NTooltip placement="top" :delay="380">
            <template #trigger>
              <div class="cc-mp-effort-head">
                <span class="cc-mp-effort-title">{{ effortName }}</span>
                <span :key="shownEffortRaw" class="cc-mp-effort-value" aria-live="polite">{{ shownEffortText }}</span>
              </div>
            </template>
            {{ effortHint }}
          </NTooltip>
          <StepSlider
            :steps="effortSteps"
            :index="committedEffortIdx"
            :disabled="disabled || saving || efforts.length <= 1"
            :show-labels="false"
            :flow-at-max="true"
            :aria-label="effortName"
            @preview="onEffortPreview"
            @commit="onEffortCommit"
          />
        </div>
      </template>

      <small v-if="fault" role="alert" class="cc-mp-fault">{{ fault }}</small>
    </div>

    <!-- 独立思考深度浮层（侧边对话等未传 withModel 的入口） -->
    <div
      v-else-if="active === k && k === 'effort'"
      :id="rootId"
      :ref="el => { if (el) menu = el as HTMLElement; }"
      :data-turn-menu="k"
      class="cc-mp-effort-panel"
      role="dialog"
      :aria-label="effortName"
    >
      <div class="cc-mp-effort">
        <NTooltip placement="top" :delay="380">
          <template #trigger>
            <div class="cc-mp-effort-head">
              <span class="cc-mp-effort-title">{{ effortName }}</span>
              <span :key="shownEffortRaw" class="cc-mp-effort-value" aria-live="polite">{{ shownEffortText }}</span>
            </div>
          </template>
          {{ effortHint }}
        </NTooltip>
        <StepSlider
          :steps="effortSteps"
          :index="committedEffortIdx"
          :disabled="disabled || saving || efforts.length <= 1"
          :show-labels="false"
          :flow-at-max="true"
          :aria-label="effortName"
          @preview="onEffortPreview"
          @commit="onEffortCommit"
        />
      </div>
      <small v-if="fault" role="alert" class="cc-mp-fault">{{ fault }}</small>
    </div>

    <!-- 任务模式 / 操作授权浮层 -->
    <div
      v-else-if="active === k && (k === 'mode' || k === 'approval')"
      :id="rootId"
      :ref="el => { if (el) menu = el as HTMLElement; }"
      :data-turn-menu="k"
      class="cc-mp-choice-pop"
      role="menu"
      :aria-label="title(k)"
    >
      <strong>{{ title(k) }}</strong>
      <template v-if="pending">
        <p>{{ values.approval === 'full' ? tr("完全访问允许任务执行操作时不再逐次询问。", "Allow actions without asking each time.") : tr("自动审批允许任务在工作区内直接修改文件。", "Allow automatic workspace edits.") }}</p>
        <div class="cc-mp-choice-actions">
          <NButton data-safe="true" size="small" :disabled="saving" @click="m.close()">{{ tr("取消", "Cancel") }}</NButton>
          <NButton size="small" :type="values.approval === 'full' ? 'error' : 'warning'" :loading="saving" :disabled="disabled"
            @click="m.consent.value = true; m.apply()">{{ tr("确认切换", "Confirm") }}</NButton>
        </div>
      </template>
      <template v-else>
        <NButton v-for="value in group" :key="value" quaternary role="menuitemradio" :disabled="saving || disabled"
          :aria-checked="current[k] === value" :class="{ 'is-danger': k === 'approval' && value === 'full' }" @click="choose(k, value)">
          <Glyph :path="modeIcons[value]" :size="16" />
          <span>{{ name(k, value) }}</span>
          <Glyph v-if="current[k] === value" name="check" :size="14" />
        </NButton>
        <NButton v-if="k === 'mode'" quaternary :disabled="saving" @click="m.workflow">{{ tr("打开工作流", "Open workflows") }}</NButton>
      </template>
      <small v-if="fault" role="alert">{{ fault }}</small>
    </div>
  </NPopover>
</template>

<style scoped>
.cc-chip { min-width: 0; max-width: 100%; }
.cc-chip :deep(.n-button__content) { gap: 4px; min-width: 0; max-width: 100%; }
.cc-model-chip { margin-inline-start: auto; max-width: 38%; flex: 0 1 auto; }
@container inline-compose (max-width:520px) {
  .cc-chip .cc-chip-label,
  .cc-chip .cc-model-effort { display: none; }
  .cc-chip { padding-inline: 5px; }
  .cc-model-chip { max-width: 30%; }
}
</style>
