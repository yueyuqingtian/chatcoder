<script setup lang="ts">
import { icon,type TabKey } from "./Hub";
const props=defineProps<{id:TabKey; size:number}>();
const SymbolPath=()=>icon(props.id,props.size);
</script>

<template>
  <SymbolPath/>
</template>
