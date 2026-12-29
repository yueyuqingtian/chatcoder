<script setup lang="ts">
import {onBeforeUnmount} from "vue";
import {makePetHost} from "../adapters/petSettings";
import {PetSettings} from "../plugins/pets";
import {getPetHostBridge} from "../ports/hostPort";
import type {NativeScope} from "../native/scope";
defineProps<{scope:NativeScope}>();
const scopeEnd=new AbortController();
const host=makePetHost(getPetHostBridge(),scopeEnd.signal);
onBeforeUnmount(()=>scopeEnd.abort());
</script>
<template><PetSettings :host="host"/></template>
