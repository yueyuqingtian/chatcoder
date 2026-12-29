<script setup lang="ts">
/** S06 电脑操控主设置页：基础配置与操作路线库两页签切换。 */
import { ref } from "vue";
import GeneralChoice from "./GeneralChoice.vue";
import type { DesktopHost } from "../../core/desktop";
import DesktopBasic from "./DesktopBasic.vue";
import RecipeLibrary from "./RecipeLibrary.vue";
import "../../plugins/desktop.css";
import "../../design/desktopAccess.css";

defineOptions({ name: "DesktopSettings" });
const props = defineProps<{ host: DesktopHost }>();

const tab = ref<"basic" | "recipes">("basic");
const tabs = ["basic", "recipes"] as const;
</script>

<template>
  <div class="wb-desktop">
    <div class="ui-toolbar perm-tabs-bar">
      <GeneralChoice size="md" :label="host.t('dp.tab.group')" :values="tabs.map(key=>[key,host.t('dp.tab.'+key)] as const)" :current="tab" @change="tab=$event"/>
    </div>
    <DesktopBasic v-if="tab === 'basic'" :host="host" />
    <RecipeLibrary v-else :host="host" />
  </div>
</template>
<style scoped>
.wb-desktop {gap:12px;}
.wb-desktop>.ui-toolbar {margin:0;padding-block:0;}
</style>
