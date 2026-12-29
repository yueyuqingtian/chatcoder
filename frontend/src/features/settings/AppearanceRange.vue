<script setup lang="ts">
import {onMounted,useTemplateRef} from "vue";
import {iconGlyph} from "../../design/glyph";
const Reset=()=>iconGlyph("undo",15,"rotate-ccw");
import {NSlider,NTooltip} from "naive-ui";
import type {AppearanceHost,AppearanceState,Range} from "../../core/appearance";
import {rangeText} from "../../design/appearancePreview";
import GeneralRow from "./GeneralRow.vue";
const p=defineProps<{
  host:AppearanceHost;ui:AppearanceState;field:Range;label:string;note:string;
  min:number;max:number;step:number;reset?:number;
}>();
const row=useTemplateRef<HTMLElement>("row");
// Naive 的方向键仍由滑块处理；补上旧版原生范围控件 Home/End 两个边界键。
function boundaryKey(e:KeyboardEvent){
  if(e.isComposing||e.ctrlKey||e.altKey||e.metaKey||!(e.target instanceof Element)||!e.target.closest('[role="slider"],.n-slider'))return;
  if(e.key!=="Home"&&e.key!=="End")return;
  e.preventDefault();e.stopPropagation();change(e.key==="Home"?p.min:p.max);
}
function change(value:number|number[]) {
  if(typeof value==="number"&&Number.isFinite(value)&&value!==p.ui[p.field])p.host.prefs({[p.field]:value});
}
// plan-20261217-continued：Naive 将自定义属性放到外层，读屏需要为可聚焦的滑块本身命名。
onMounted(()=>row.value?.querySelector('[role="slider"]')?.setAttribute("aria-label",p.label));
</script>
<template>
  <GeneralRow :class="{'appearance-range':reset!==undefined}" appearance :label="label" :note="note">
    <div ref="row" class="ui-slider-row" @keydown.capture="boundaryKey" :data-pref="field">
      <div class="ui-slider-root"><NSlider :value="ui[field]" :min="min" :max="max" :step="step" :tooltip="false"
        :aria-label="label" :format-tooltip="n=>rangeText(field,n)" @update:value="change"/></div>
      <output class="ui-slider-value">{{ rangeText(field,ui[field]) }}</output>
    </div>
      <NTooltip v-if="reset!==undefined" :delay="280">
        <template #trigger>
          <button type="button" class="btn btn-ghost btn-xs btn-icon-only" :disabled="ui[field]===reset" :aria-label="'重置'+label"
            @click="reset!==undefined&&change(reset)"><Reset/></button>
        </template>
        恢复默认值 {{ rangeText(field,reset) }}
      </NTooltip>

  </GeneralRow>
</template>
