<script setup lang="ts">
import {toneIcon,statuses,type Tone} from "../../panels/TaskSummary";
import SummaryIcon from "./SummaryIcon.vue";
defineProps<{tone:Tone}>();
</script>
<template><span class="ts-step-status" :data-tone="tone" role="img" :aria-label="statuses[tone]"><SummaryIcon :name="toneIcon(tone)" fallback="M8 5v14M16 5v14"/></span></template>
