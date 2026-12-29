<script setup lang="ts">
import {NButton} from "naive-ui";
defineProps<{options:string[]}>();
const selected=defineModel<string[]>({required:true});
function toggle(value:string){
  selected.value=selected.value.includes(value)?selected.value.filter(x=>x!==value):[...selected.value,value];
}
</script>
<template>
  <div class="wb-setting-actions" role="group" aria-label="思考档位">
    <NButton v-for="value in new Set([...options,...selected])" :key="value" size="small" :type="selected.includes(value)?'primary':'default'"
      :aria-pressed="selected.includes(value)" @click="toggle(value)">{{value}}</NButton>
  </div>
</template>
