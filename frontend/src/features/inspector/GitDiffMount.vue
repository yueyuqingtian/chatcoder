<script setup lang="ts">
import {onBeforeUnmount,onMounted,ref} from "vue";
import type {GitPort} from "../../panels/git/contract";
const props=defineProps<{p:GitPort}>();
const host=ref<HTMLElement>();
// plan-core4-1228：逆序切换时新行可以先挂载，旧行只能移除自己的目标。
onMounted(()=>{if(host.value)props.p.mountDiff(host.value);});
onBeforeUnmount(()=>{if(host.value)props.p.unmountDiff(host.value);});
</script>
<template><div ref="host" class="wb-git-diff" /></template>
