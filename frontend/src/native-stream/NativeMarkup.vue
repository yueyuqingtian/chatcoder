<script setup lang="ts">
import { computed, provide } from "vue";
import { liveFence } from "../core/liveFence";
import { prosePieces } from "./prose";
import { RichArticle, rich } from "./markdownTree";
import NativeCodeBlock from "./NativeCodeBlock.vue";
import type { NativeTranscriptModel } from "./types";
const props=defineProps<{source:string;model:NativeTranscriptModel;live?:boolean;archive?:object}>();
provide("streaming-markup",computed(()=>!!props.live));
const fence=computed(()=>props.live?liveFence(props.source,120_000):undefined);
const plain=computed(()=>!rich.test(props.source) || props.source.length>240_000);
const pieces=computed(()=>props.live && !fence.value && !plain.value ? prosePieces(props.source):undefined);
</script>
<template>
  <div class="md-body ntr-markup" :class="{'md-body-stream':live}" :data-rendered-length="source.length">
    <NativeCodeBlock v-if="fence" :source="fence.source" :language="fence.language" :en="model.en"/>
    <p v-else-if="plain" class="ntr-plain">{{source}}</p>
    <template v-else-if="pieces"><RichArticle v-for="(part,i) in pieces" :key="i" :source="part" :model="model"/></template>
    <RichArticle v-else :source="source" :model="model" :archive="live?undefined:archive"/>
  </div>
</template>
