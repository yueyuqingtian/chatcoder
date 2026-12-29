<script setup lang="ts">
import "../../plugins/settingRows.css";
defineProps<{label:string;note?:string}>();
</script>
<template>
  <div class="wb-setting-row">
    <div><strong>{{label}}</strong><p v-if="note">{{note}}</p></div>
    <div class="wb-setting-actions"><slot/></div>
  </div>
</template>
