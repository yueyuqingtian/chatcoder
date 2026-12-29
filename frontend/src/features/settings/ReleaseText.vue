<script setup lang="ts">
import {computed,onBeforeUnmount,shallowRef,useTemplateRef,watch} from "vue";
import {parseSource} from "../../../../client/src/plugins/articlePlans";
import type {AboutHost} from "../../core/about";
import {projectRelease} from "../../core/releaseProjection";
import {articleViews,NativeArticle} from "../../plugins/nativeArticle";
import ReleaseTree from "./ReleaseTree.vue";

const props=defineProps<{host:AboutHost;source:string}>();
const view=shallowRef(articleViews.get("article")??NativeArticle);
const unsubscribe=articleViews.subscribe(()=>{view.value=articleViews.get("article")??NativeArticle;});
onBeforeUnmount(unsubscribe);
const plan=computed(()=>props.host.article(props.source));
const safe=computed(()=>projectRelease(props.source,parseSource));
const target=useTemplateRef<HTMLDivElement>("target");
// 只有旧客户端提供门户。通用桥撤回、切换版本或离页都必须释放它。
watch([target,()=>props.source,()=>props.host],([node,source,host],_,cleanup)=>{
  if(node&&host.rich)cleanup(host.rich(node,source));
},{flush:"post"});
</script>
<template>
  <div v-if="plan" class="md-body" data-notes-renderer="vue"><component :is="view" :tail="plan"/></div>
  <div v-else-if="host.rich" ref="target" data-notes-renderer="compat"/>
  <div v-else class="md-body" data-notes-renderer="compat"><ReleaseTree :key="source" :items="safe" :open-release="host.openRelease"/></div>
</template>
