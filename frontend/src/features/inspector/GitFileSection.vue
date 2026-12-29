<script setup lang="ts">
import {computed} from "vue";
import {NCollapseTransition,NTooltip} from "naive-ui";
import type {GitPort,Area} from "../../panels/git/contract";
import Glyph from "../../design/atoms/Glyph.vue";
import GitWindow from "./GitWindow.vue";
import GitFileRow from "./GitFileRow.vue";
import GitMoreMenu from "./GitMoreMenu.vue";
import GitAction from "./GitAction.vue";
import {icon} from "./GitIcons";
const props=defineProps<{p:GitPort;area:Area;label:string}>();
const rows=computed(()=>props.p.rows[props.area]),expanded=computed(()=>!props.p.collapsed[props.area]);
const countBadge=computed(()=>rows.value.length>999?"999+":String(rows.value.length));
const selected=computed(()=>props.p.select?.section===props.area?rows.value.findIndex(r=>r.path===props.p.select?.path):-1);
const staged=computed(()=>props.area==="staged"),unknown=computed(()=>props.area==="untracked");
function paths(){return rows.value.map(r=>r.path);}
function all(){if(staged.value)props.p.unstage(paths());else props.p.stage(paths());}
const items=computed(()=>[
  {label:"全部暂存",use:all},
  {label:unknown.value?"贮藏当前改动（含未跟踪）…":"贮藏当前改动…",use:props.p.addStash},
  {danger:true,label:unknown.value?"删除全部未跟踪文件…":"放弃全部工作区更改…",use:()=>props.p.pending({
    kind:"discard",paths:unknown.value?[]:paths(),untracked:unknown.value?paths():[],label:props.label+"（"+rows.value.length+" 个文件）",
  })},
]);
</script>
<template>
  <section v-if="rows.length" class="gp-section">
    <div class="gp-section-head"><button type="button" class="gp-section-title" :aria-expanded="expanded" @click="p.toggle(area)">
      <Glyph :size="12" :path="expanded?icon.down:icon.right"/><span class="gp-section-label">{{label}}</span>
      <NTooltip v-if="rows.length>999" :delay="300"><template #trigger><span class="gp-count">{{countBadge}}</span></template>共 {{rows.length.toLocaleString("zh-CN")}} 个文件</NTooltip>
      <span v-else class="gp-count">{{countBadge}}</span>
    </button><div class="gp-section-actions"><GitAction :label="staged?'全部取消暂存':'全部暂存 '+label" :path="staged?icon.minus:icon.plus" :disabled="!!p.busy" @activate="all"/>
      <GitMoreMenu v-if="!staged" :label="label+'的更多操作'" :items="items" :disabled="!!p.busy"/></div></div>
    <!-- plan-r0108-13：改用平滑折叠容器取代裸 v-if 瞬切（AGENTS.md §2）。 -->
    <NCollapseTransition :show="expanded"><div class="gp-section-body"><GitWindow :key="area+':'+p.filter" :rows="rows" :row-key="r=>r.path" :active="selected" v-slot="{row}">
      <GitFileRow :p="p" :r="row"/></GitWindow></div></NCollapseTransition>
  </section>
</template>
