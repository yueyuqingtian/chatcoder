<script setup lang="ts">
import {NButton} from "naive-ui";
defineProps<{length:number;size:number;page:number;counts?:boolean}>();
defineEmits<{move:[number]}>();
</script>
<template><div v-if="length>size" class="wf-chunk-nav"><NButton size="tiny" :disabled="page<=0" @click="$emit('move',page-1)">上一页</NButton><span role="status">{{counts?(page*size+1)+"–"+Math.min(length,(page+1)*size)+" / "+length:(page+1)+" / "+Math.ceil(length/size)}}</span><NButton size="tiny" :disabled="(page+1)*size>=length" @click="$emit('move',page+1)">下一页</NButton></div></template>
