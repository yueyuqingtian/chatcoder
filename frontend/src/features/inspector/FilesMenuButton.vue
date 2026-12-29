<script setup lang="ts">
import { computed } from "vue";
import { NButton, NDropdown } from "naive-ui";
import { glyph } from "../../design/glyph";
import type { Command } from "../../panels/Files";

const props = withDefaults(defineProps<{
  label: string;
  options: Command[];
  disabled?: boolean;
  path?: string;
  active?: boolean;
}>(), {
  disabled: false,
  path: "M5 12h.4M12 12h.4M19 12h.4",
  active: undefined,
});

const dropdownOptions = computed(() =>
  props.options.map((o, key) => ({
    label: o.label,
    key,
    disabled: o.disabled,
    icon: o.active ? () => glyph("check", 14) : undefined,
  })),
);

function onSelect(key: number) {
  props.options[key]?.use();
}
</script>

<template>
  <NDropdown
    trigger="click"
    keyboard
    :disabled="disabled"
    placement="bottom-end"
    :options="dropdownOptions"
    @select="onSelect"
  >
    <NButton
      quaternary
      size="tiny"
      :disabled="disabled"
      :aria-label="label"
      aria-haspopup="menu"
      :aria-pressed="active"
    >
      <svg
        width="16"
        height="16"
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        :stroke-width="active == null ? 3.3 : 1.8"
        stroke-linecap="round"
        aria-hidden="true"
      >
        <path :d="path" />
      </svg>
    </NButton>
  </NDropdown>
</template>
