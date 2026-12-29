<script setup lang="ts" generic="T extends string">
import {NButton} from "naive-ui";
defineProps<{label:string;value:T;items:readonly (readonly [T,string,...unknown[]])[]}>();
const emit=defineEmits<{change:[next:T]}>();
</script>
<template>
  <div class="wb-setting-actions" role="group" :aria-label="label">
    <NButton v-for="[key,text] in items" :key="key" size="small" :type="value===key?'primary':'default'"
      :aria-pressed="value===key" @click="key!==value&&emit('change',key)">{{text}}</NButton>
  </div>
</template>
