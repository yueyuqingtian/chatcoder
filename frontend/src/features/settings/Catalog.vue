<script setup lang="ts">
import { SettingsNavigation } from "../../plugins/settingsNavigation";
import { catalogFor } from "../../native-inspector/catalog";
import type { NativeScope } from "../../native/scope";
const props=defineProps<{scope:NativeScope;hidden?:boolean}>();
const catalog=catalogFor(props.scope);
</script>
<template><SettingsNavigation :catalog="catalog" :hidden="!!hidden"/></template>
