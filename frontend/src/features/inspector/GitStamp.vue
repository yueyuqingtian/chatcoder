<script setup lang="ts">
import type {GitPort} from "../../panels/git/contract";
import GitTip from "./GitTip.vue";
defineProps<{p:GitPort;date:string}>();
</script>
<template><GitTip :label="p.date(date)"><time class="gp-hist-when" :datetime="date">{{p.ago(date)}}</time></GitTip></template>
