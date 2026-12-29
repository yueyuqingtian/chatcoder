<script setup lang="ts">
import { computed,useTemplateRef } from "vue";
import type { NativeScope } from "../../native/scope";
import { classicHome } from "../../native-desk/slots";
import { insertHomeDraft } from "../../native-desk/landing";
import { ProjectPicker } from "../../native-desk/projects";
import { NativeStamp } from "../../native-desk/stamp";
import { NativeTexture, NativeActivity } from "../../native-desk/almanac";
import { QuickDrafts } from "../../plugins/taskStarters";

const { scope }=defineProps<{scope:NativeScope}>();
const homeRoot=useTemplateRef<HTMLElement>("homeRoot");
const en=computed(()=>scope.language==="en");
const items=computed(()=>[
  [en.value?"Explore project":"了解项目",en.value?"Find the entry point and explain how to run the project.":"帮我梳理项目结构、主要入口和本地启动步骤。","m5 6 7-3 7 3v12l-7 3-7-3Zm7-3v18"],
  [en.value?"Review changes":"审查改动",en.value?"Review my uncommitted changes, prioritizing regressions.":"帮我审查当前未提交的改动，按影响列出可能的问题和改进建议。","M4 5h16v14H4Zm5 6 2 2 4-4"],
  [en.value?"Add tests":"补充测试",en.value?"Add tests for the current changes.":"根据当前改动找出未覆盖的边界情况，补充相应的测试。","M6 12l4 4 8-8"],
].map(([name,prompt,path])=>({name,prompt,path,choose:(event?:MouseEvent)=>{
  if(homeRoot.value)insertHomeDraft(scope,homeRoot.value,event,prompt);
}})));
</script>

<template>
  <div ref="homeRoot" class="workspace workspace-empty wb-home native-home" data-plugin="home">
    <NativeTexture/>
    <div class="ws-body ws-empty">
      <div class="empty-state es-home">
        <div class="es-hero">
          <div class="es-hero-inner mo-stagger">
            <div class="es-welcome">
              <div class="es-headline">
                <h1 class="es-title">{{ en?"Just chat — the code writes itself":"聊着聊着，代码就写好了" }}</h1>
                <div class="es-sub es-sub-ws"><span>{{ en?'Current project':'当前项目' }}</span><ProjectPicker :scope="scope"/></div>
              </div>
              <NativeStamp :scope="scope"/>
            </div>
            <NativeActivity :scope="scope"/>
          </div>
        </div>
        <div class="es-composer">
          <div class="desk-new-task">
            <QuickDrafts v-if="!classicHome()" :label="en?'Task suggestions':'快捷填入任务'" :hint="en?'Insert example':'填入示例'" :items="items" :draft-only="en?'Draft only':'仅填入，不发送'"/>
            <slot/>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style src="./homeParity.css"></style>
