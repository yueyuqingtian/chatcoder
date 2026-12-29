<script setup lang="ts">
import { NInput } from "naive-ui";
import type { FileRow } from "../../panels/Files";
import PassiveTip from "../../design/PassiveTip.vue";
import PrintGlyph from "../../design/PrintGlyph.vue";
import "../../panels/files.css";

const props = defineProps<{
  viewport: FileRow[];
  menuOpen: boolean;
  rowHeight: number;
  height: number;
  remote: boolean;
  value: string;
  error: string;
  busy: boolean;
  type: (v: string) => void;
  save: () => void;
  cancel: () => void;
}>();

const FOLDER_PATH = "M3 5h7l2 3h9v12H3Z";
const DOC_PATH = "M5 3h9l5 5v13H5zM14 3v5h5M9 13h6m-6 4h6";

function onRenameFocus(e: FocusEvent) {
  if (e.target instanceof HTMLInputElement) e.target.select();
}

function onRenameKeydown(e: KeyboardEvent) {
  e.stopPropagation();
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Enter") {
    e.preventDefault();
    props.save();
  }
  if (e.key === "Escape") {
    e.preventDefault();
    props.cancel();
  }
}

function onRowContext(e: MouseEvent, row: FileRow) {
  e.preventDefault();
  e.stopPropagation();
  row.context(e.clientX, e.clientY);
}
</script>

<template>
  <div class="ft-tree-inner wb-file-rows" :style="{ height: `${height}px` }">
    <div
      v-for="r in viewport"
      :id="r.id"
      :key="r.path"
      role="treeitem"
      :aria-level="r.depth + 1"
      :aria-expanded="r.dir ? r.open : undefined"
      v-bind="{ 'aria-description': r.path }"
      :aria-selected="r.selected"
      :class="[
        'ft-row',
        !r.dir && 'ft-file',
        r.dir && !r.depth && 'ft-project',
        r.selected && 'active',
        r.cursor && 'is-cursor',
        r.delay != null && 'is-entering',
      ]"
      :style="{
        height: `${rowHeight}px`,
        transform: `translateY(${r.offset}px)`,
        paddingLeft: remote ? '4px' : `min(${4 + r.depth * 14}px,32%)`,
        '--i': r.delay,
      }"
      @click="!r.editing && r.activate()"
      @contextmenu="onRowContext($event, r)"
    >
      <span v-if="!remote" class="ft-chev">
        <PrintGlyph
          v-if="r.dir"
          name=""
          :size="12"
          :fallback="r.open ? 'm5 9 7 7 7-7' : 'm9 5 7 7-7 7'"
        />
      </span>

      <component :is="r.icon" v-if="r.icon" />
      <PrintGlyph v-else name="" :size="16" :fallback="r.dir ? FOLDER_PATH : DOC_PATH" />

      <NInput
        v-if="r.editing"
        class="ft-rename"
        size="tiny"
        autofocus
        :value="value"
        :disabled="busy"
        :input-props="{ 'aria-label': '新名称' }"
        :status="error ? 'error' : undefined"
        @focus="onRenameFocus"
        @update:value="type"
        @keydown="onRenameKeydown"
      />

      <PassiveTip v-else :label="r.path" :covered="menuOpen">
        <span class="ft-label">
          <span class="ft-name">
            <template v-if="r.hit">
              {{ r.name.slice(0, r.hit[0]) }}<mark class="ft-mark">{{ r.name.slice(r.hit[0], r.hit[1]) }}</mark>{{ r.name.slice(r.hit[1]) }}
            </template>
            <template v-else>{{ r.name }}</template>
          </span>
          <span v-if="r.folder" class="ft-directory">{{ r.folder }}</span>
        </span>
      </PassiveTip>

      <span
        v-if="r.mark"
        :class="['ft-git-mark', `mark-${r.mark === '•' ? 'dir' : r.mark.toLowerCase()}`]"
        :aria-label="r.mark === '•' ? '目录中有 Git 变更' : `Git 状态 ${r.mark}`"
      >
        {{ r.mark }}
      </span>
    </div>
  </div>
</template>
