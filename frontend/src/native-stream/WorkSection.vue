<script setup lang="ts">
import {ref,watch} from "vue";
import {NCollapseTransition} from "naive-ui";
const p=defineProps<{process:boolean;open:boolean}>();
const mounted=ref(false);
watch(()=>p.open,v=>{if(v)mounted.value=true;},{immediate:true});
</script>

<template>
  <slot v-if="!process"/>
  <NCollapseTransition v-else :show="open" :appear="false">
    <div v-if="mounted" class="ntr-work-steps" :inert="!open"><slot/></div>
  </NCollapseTransition>
</template>

<style scoped>
.ntr-work-steps{display:flex;flex-direction:column;gap:var(--flow-gap);min-width:0}
</style>
