<script setup lang="ts">
import { computed } from "vue";
import SurfaceBoundary from "./shell/SurfaceBoundary.vue";
import { NButton } from "naive-ui";
import {useRuntime} from "../app/runtime";
import type { NativeScope } from "../native/scope";
const {scope}=defineProps<{scope:NativeScope}>();
const {render}=useRuntime();
const en=computed(()=>scope.language==="en");
const page=computed(()=>({
  view:render.view("page."+scope.route),
  name:scope.route==="market"?(en.value?"Marketplace":"拓展市场"):
    scope.route==="scheduled"?(en.value?"Automations":"自动化"):(en.value?"Archive":"已归档"),
}));
</script>

<template>
  <section class="desk-page ui-page" :data-page="scope.route">
    <header class="desk-tools">
      <h1>{{page.name}}</h1>
      <div id="native-page-actions" class="ui-page-head-actions"/>
      <NButton quaternary @click="scope.navigate('workspace')">{{en?'Back':'返回工作区'}}</NButton>
    </header>
    <SurfaceBoundary :key="scope.route" :area="scope.route" :en="en">
      <component v-if="page.view" :is="page.view" :scope="scope"/>
      <p v-else role="alert">该页面未启用，请返回工作区。</p>
    </SurfaceBoundary>
  </section>
</template>
