<script setup lang="ts">
import {NTooltip} from "naive-ui";
import Glyph from "../../design/atoms/Glyph.vue";
import {composerIcons as ICONS} from "./composerIcons";
defineProps<{label:string;hint:string;disabled:boolean;busy:boolean}>();
const emit=defineEmits<{activate:[event:MouseEvent]}>();
</script>
<template>
  <NTooltip placement="top" :keep-alive-on-hover="false">
    <template #trigger>
      <span class="cc-attach-slot">
        <button
          type="button"
          class="cc-icon-btn cc-attach-btn"
          :disabled="disabled"
          :aria-label="label"
          @click="emit('activate',$event)"
        >
          <span v-if="busy" class="cc-btn-spinner" aria-hidden="true"></span>
          <Glyph v-else :path="ICONS.paperClip" :size="16" />
        </button>
      </span>
    </template>
    {{ hint }}
  </NTooltip>
</template>
