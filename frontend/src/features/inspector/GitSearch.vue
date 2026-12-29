<script setup lang="ts">
import { NInput } from "naive-ui";
import Glyph from "../../design/atoms/Glyph.vue";
defineProps<{label:string; placeholder:string; value:string}>();
defineEmits<{change:[text:string]}>();
</script>
<template>
  <NInput size="small" clearable :value="value" :placeholder="placeholder" :input-props="{'aria-label':label,spellcheck:false}"
    @update:value="$emit('change',$event)"><template #prefix><Glyph name="search" :size="14" /></template></NInput>
</template>
