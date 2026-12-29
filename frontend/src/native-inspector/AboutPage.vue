<script setup lang="ts">
import type {NativeScope} from "../native/scope";
import {About} from "../plugins/about";
import {makeAboutHost} from "./details";
defineProps<{scope:NativeScope}>();
const host=makeAboutHost();
</script>
<template><About :host="host"/></template>
