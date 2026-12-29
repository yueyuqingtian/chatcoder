<script setup lang="ts">
import { NButton } from "naive-ui";
import Glyph from "../../design/atoms/Glyph.vue";
import GitTip from "./GitTip.vue";
withDefaults(defineProps<{ label:string; path?:string; disabled?:boolean; primary?:boolean; busy?:boolean; note?:string; pressed?:boolean }>(),{pressed:undefined});
defineEmits<{ activate:[] }>();
</script>
<template>
  <GitTip v-if="path" :label="note || label">
    <NButton size="tiny" quaternary circle :disabled="disabled" :loading="busy" :aria-label="label"
      :aria-pressed="pressed" @click="$emit('activate')"><Glyph :path="path" :size="14"/></NButton>
  </GitTip>
  <NButton v-else size="tiny" :quaternary="!primary" :type="primary ? 'primary' : 'default'"
    :disabled="disabled" :loading="busy" :aria-pressed="pressed" @click="$emit('activate')">{{ label }}</NButton>
</template>
