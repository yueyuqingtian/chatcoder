<script setup lang="ts">
import { computed, nextTick, onMounted, onBeforeUnmount, ref, useTemplateRef, watch } from "vue";
import { NTooltip } from "naive-ui";
import type { SettingsCatalog } from "../../core/host";
import Glyph from "../../design/atoms/Glyph.vue";
import "../../plugins/settingsNavigation.css";

const props = defineProps<{ catalog: SettingsCatalog; hidden?: boolean }>();
const list = useTemplateRef<HTMLDivElement>("list");
const searchInput = useTemplateRef<HTMLInputElement>("searchInput");
const query = ref("");
let observer: ResizeObserver | undefined;

// plan-r0108-13：设置左侧导航新增实时关键词搜索过滤，22 项配置一眼直达（支持 Ctrl+F 聚焦、Esc 清空）。
const filteredGroups = computed(() => {
  const q = query.value.trim().toLowerCase();
  if (!q) return props.catalog.groups;
  const terms = q.split(/\s+/).filter(Boolean);
  return props.catalog.groups
    .map((group) => ({
      ...group,
      rows: group.rows.filter((row) => {
        const hay = `${row.label} ${row.id} ${row.keywords || ""}`.toLowerCase();
        return terms.every((term) => hay.includes(term));
      }),
    }))
    .filter((group) => group.rows.length > 0);
});

function revealCurrent() {
  const box = list.value;
  if (!box || props.hidden || !box.clientHeight) return;
  const row = box.querySelector<HTMLElement>('[aria-current="page"]');
  if (!row) return;
  const pane = box.getBoundingClientRect();
  const item = row.getBoundingClientRect();
  const top = pane.top + box.clientTop;
  const bottom = top + box.clientHeight;
  if (item.top < top) box.scrollTop += item.top - top;
  else if (item.bottom > bottom) box.scrollTop += item.bottom - bottom;
}

function onGlobalFind(e: KeyboardEvent) {
  if (props.hidden || e.isComposing) return;
  if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "f") {
    const tag = (document.activeElement as HTMLElement | null)?.tagName;
    if (tag === "INPUT" || tag === "TEXTAREA") return;
    e.preventDefault();
    searchInput.value?.focus();
    searchInput.value?.select();
  }
}

onMounted(() => {
  if (list.value) {
    observer = new ResizeObserver(revealCurrent);
    observer.observe(list.value);
  }
  window.addEventListener("keydown", onGlobalFind);
  revealCurrent();
});
onBeforeUnmount(() => {
  observer?.disconnect();
  window.removeEventListener("keydown", onGlobalFind);
});
watch(() => [props.catalog.active, props.hidden], () => nextTick(revealCurrent), { flush: "post" });

function moveFocus(event: KeyboardEvent) {
  if (event.isComposing || event.keyCode === 229 || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
  const rows = Array.from(list.value?.querySelectorAll<HTMLButtonElement>("button.sb-nav-item") ?? []);
  const index = rows.indexOf(event.target as HTMLButtonElement);
  if (index < 0) return;
  const next = event.key === "Home" ? 0 : event.key === "End" ? rows.length - 1
    : (index + (event.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
  event.preventDefault();
  rows[next].focus();
}

function onSearchKey(e: KeyboardEvent) {
  if (e.key === "Escape" && query.value) {
    e.preventDefault();
    e.stopPropagation();
    query.value = "";
  } else if (e.key === "ArrowDown") {
    const first = list.value?.querySelector<HTMLButtonElement>("button.sb-nav-item");
    if (first) {
      e.preventDefault();
      first.focus();
    }
  } else if (e.key === "Enter") {
    const first = filteredGroups.value[0]?.rows[0];
    if (first) {
      e.preventDefault();
      first.open();
    }
  }
}
</script>

<template>
  <nav class="sidebar sb settings-sidebar wb-settings" :class="{ collapsed: hidden }"
       :aria-label="catalog.name" data-plugin="settings-navigation">
    <div class="sb-head" aria-hidden="true" />
    <div class="settings-return">
      <NTooltip :delay="400">
        <template #trigger>
          <button type="button" class="btn btn-ghost btn-lg sb-back-item" @click="catalog.back()">
            <span class="sb-back-icon"><Glyph name="back" :size="16" :path="catalog.backGlyph" /></span>
            <span>{{ catalog.backLabel }}</span>
          </button>
        </template>
        {{ catalog.backLabel }}
      </NTooltip>
      <div class="settings-nav-search">
        <span class="settings-nav-search-ic" aria-hidden="true">
          <Glyph name="search" :size="14" :path="catalog.searchGlyph" />
        </span>
        <input
          ref="searchInput"
          v-model="query"
          type="text"
          class="settings-nav-search-input"
          :placeholder="catalog.placeholder"
          :aria-label="catalog.placeholder"
          @keydown="onSearchKey"
        />
        <button
          v-if="query"
          type="button"
          class="settings-nav-search-clear"
          aria-label="清空搜索"
          @click="query = ''; searchInput?.focus()"
        >×</button>
      </div>
    </div>
    <div ref="list" class="sb-list" @keydown="moveFocus">
      <div v-for="group in filteredGroups" :key="group.id" class="sb-section-group">
        <div class="sb-section-label">{{ group.name }}</div>
        <button v-for="row in group.rows" :key="row.id" type="button"
                class="btn btn-ghost btn-lg btn-block sb-nav-item"
                :class="{ active: catalog.active === row.id }" :data-page="row.id"
                :aria-current="catalog.active === row.id ? 'page' : undefined" @click="row.open()">
          <span class="sb-nav-icon"><Glyph :name="row.id" :size="18" :path="row.glyph" /></span>
          <span class="sb-nav-label">{{ row.label }}</span>
        </button>
      </div>
      <div v-if="!filteredGroups.length" class="settings-nav-empty" role="status">
        {{ catalog.noMatches }}
      </div>
    </div>
  </nav>
</template>

<style scoped>
.settings-nav-search {
  position: relative;
  display: flex;
  align-items: center;
  margin: 4px 0 8px;
}
.settings-nav-search-ic {
  position: absolute;
  left: 9px;
  display: inline-flex;
  color: var(--text-3);
  pointer-events: none;
}
.settings-nav-search-input {
  width: 100%;
  height: 30px;
  padding: 0 26px 0 28px;
  border-radius: var(--r-md);
  border: 1px solid var(--border);
  background: var(--color-input, var(--bg-panel));
  color: var(--text-1);
  font: inherit;
  font-size: 12.5px;
  line-height: 1.4;
  outline: none;
  transition: border-color var(--dur-1) var(--ease-standard), background var(--dur-1) var(--ease-standard);
}
.settings-nav-search-input::placeholder { color: var(--text-3); }
.settings-nav-search-input:focus { border-color: var(--accent, var(--border-strong)); }
.settings-nav-search-clear {
  position: absolute;
  right: 4px;
  width: 20px;
  height: 20px;
  border: 0;
  border-radius: 999px;
  background: transparent;
  color: var(--text-3);
  font-size: 14px;
  line-height: 1;
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.settings-nav-search-clear:hover { background: var(--bg-hover); color: var(--text-1); }
.settings-nav-empty {
  padding: 20px 12px;
  text-align: center;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-3);
}
</style>
