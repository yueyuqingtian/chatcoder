<script setup lang="ts">
import GeneralChoice from "../../features/settings/GeneralChoice.vue";
import type {Page} from "./contract";

defineProps<{view:Page;dirty:number;stashes:number}>();
defineEmits<{change:[page:Page]}>();
const values=[["changes","更改"],["history","历史"],["branches","分支"],["stash","贮藏"]] as const;
</script>
<template>
  <GeneralChoice label="Git 视图" size="sm" :current="view" :values="values"
    :counts="{changes:dirty||undefined,stash:stashes||undefined}" @change="key=>$emit('change',key)"/>
</template>
