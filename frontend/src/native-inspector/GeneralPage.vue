<script setup lang="ts">
import {shallowRef} from "vue";
import {GeneralView} from "../plugins/general";
import type {NativeScope} from "../native/scope";
import Display from "./DisplayExtension.vue";
import {makeHost} from "./general";
const {scope}=defineProps<{scope:NativeScope}>();
const showDisplayDemo=import.meta.env.DEV && new URLSearchParams(location.search).get("settings-demo")==="display";
const target=shallowRef<HTMLElement|null>(null);
const host=makeHost(el=>target.value=el,scope);
</script>
<template>
  <GeneralView :host="host" :t="scope.t" :language="scope.language"/>
  <Teleport v-if="target && showDisplayDemo" :to="target"><Display/></Teleport>
</template>
