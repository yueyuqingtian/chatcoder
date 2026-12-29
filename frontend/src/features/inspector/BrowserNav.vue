<script setup lang="ts">
import BrowserAtomButton from "./BrowserAtomButton.vue";
import type {NavigationProps} from "../../native-inspector/browser";
defineProps<{v:NavigationProps}>();
</script>
<template><div class="bp-tool-group bp-nav"><BrowserAtomButton label="后退" path="M20 12H4m7-7-7 7 7 7" :disabled="!v.back" @activate="v.previous"/>
  <BrowserAtomButton label="前进" path="M4 12h16m-7-7 7 7-7 7" :disabled="!v.forward" @activate="v.next"/>
  <BrowserAtomButton v-if="v.loading" label="停止加载" path="M6 6l12 12M6 18 18 6" @activate="v.stop"/>
  <BrowserAtomButton v-else label="刷新" path="M4 3v7h7M4 10a8 8 0 1 1 0 5" :disabled="!v.addressed" @activate="v.reload"/>
  <BrowserAtomButton label="回到起始页" path="M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z" :disabled="v.home" @activate="v.start"/>
</div></template>
