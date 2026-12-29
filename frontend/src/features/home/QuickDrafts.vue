<script setup lang="ts">
import {NButton} from "naive-ui";
import Glyph from "../../design/atoms/Glyph.vue";
import {WorkbenchTheme} from "../../theme";
import {rowTip} from "../../plugins/rowTip";
import type {DraftTemplate} from "../../plugins/taskStarters";

const p=defineProps<{items:readonly DraftTemplate[];label:string;hint:string;draftOnly:string}>();
const {help,exit,overlay:TipOverlay}=rowTip(()=>false);
const preview=(item:DraftTemplate)=>p.draftOnly+" · "+item.prompt;
function choose(item:DraftTemplate,event:MouseEvent){exit();item.choose(event);}
</script>
<template>
  <WorkbenchTheme>
    <div class="es-starters wb-starters" data-plugin="task-starters" role="group" :aria-label="label">
      <NButton v-for="item in items" :key="item.name" size="small" quaternary
        v-bind="{...help(preview(item)),'aria-description':preview(item)}" @click="choose(item,$event)">
        <Glyph name="task-template" :size="14" :path="item.path"/>{{item.name}}
      </NButton>
      <TipOverlay/>
    </div>
  </WorkbenchTheme>
</template>
