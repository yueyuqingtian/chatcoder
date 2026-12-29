<script setup lang="ts">
import {useTemplateRef,watchPostEffect,type ComponentPublicInstance} from "vue";
import GeneralChoice from "./GeneralChoice.vue";
import {NButton,NSlider,NSwitch} from "naive-ui";
import type {PetPref} from "../../../../client/src/pet/petApi";
import PetRow from "./PetRow.vue";
const props=defineProps<{pref:PetPref|null;disabled:boolean}>();
const emit=defineEmits<{edit:[patch:Partial<PetPref>]}>();
const choices=[
  ["showBadge","显示任务数量徽标","同时运行多个任务时显示数量。"],
  ["clickThrough","点击穿透","透明区域不阻挡桌面点击。"],
  ["hideOnMinimize","主窗最小化时隐藏宠物","主窗口恢复后继续显示。"],
] as const;
const themes=["dark","light"] as const;
const ranges={
  scale:{label:"宠物大小",min:.6,max:1.6,initial:1,text:(value:number)=>Math.round(value*100)+"%"},
  maxCapsuleRows:{label:"浮窗最多显示任务数",min:1,max:5,initial:3,text:(value:number)=>value+" 个"},
} as const;
type PetRange=keyof typeof ranges;
const sliders={
  scale:useTemplateRef<ComponentPublicInstance>("petSizeSlider"),
  maxCapsuleRows:useTemplateRef<ComponentPublicInstance>("petRowsSlider"),
};
function current(name:PetRange){return props.pref?.[name]??ranges[name].initial;}
function slide(name:PetRange,value:number|number[]){
  if(!props.disabled&&props.pref&&typeof value==="number"&&Number.isFinite(value)&&value!==current(name))emit("edit",{[name]:value});
}
// Naive 的键盘焦点在内层滑块；外层同名属性不会进入无障碍树。
watchPostEffect(()=>{
  for(const name of ["scale","maxCapsuleRows"] as const){
    const rail=sliders[name].value?.$el;
    if(!(rail instanceof HTMLElement))continue;
    const thumb=rail.querySelector<HTMLElement>('[role="slider"]');
    thumb?.setAttribute("aria-label",ranges[name].label);
    thumb?.setAttribute("aria-valuetext",ranges[name].text(current(name)));
  }
});
// 恢复旧原生范围控件的两个边界键；箭头、Tab、拖动仍由 Naive 处理。
function bounds(event:KeyboardEvent){
  if(props.disabled||event.isComposing||event.altKey||event.ctrlKey||event.metaKey||event.shiftKey||
     !(event.target instanceof Element)||(event.key!=="Home"&&event.key!=="End"))return;
  const thumb=event.target.closest('[role="slider"]');
  if(!thumb)return;
  const size=sliders.scale.value?.$el, rows=sliders.maxCapsuleRows.value?.$el;
  const name:PetRange|undefined=size instanceof HTMLElement&&size.contains(thumb)?"scale":
    rows instanceof HTMLElement&&rows.contains(thumb)?"maxCapsuleRows":undefined;
  if(!name)return;
  event.preventDefault();
  event.stopPropagation();
  slide(name,event.key==="Home"?ranges[name].min:ranges[name].max);
}
</script>
<template>
  <section class="pet-preferences" @keydown.capture="bounds">
    <PetRow :label="ranges.scale.label" note="也可直接在桌面上拖拽宠物右下角角标缩放">
      <NSlider ref="petSizeSlider" :value="current('scale')" :disabled="disabled" :min="ranges.scale.min" :max="ranges.scale.max" :step=".1"
        :tooltip="false" @update:value="slide('scale',$event)"/>
      <output>{{ranges.scale.text(current('scale'))}}</output>
    </PetRow>
    <PetRow label="显示任务浮窗" note="有运行任务时实时展示思考、回复与工具进度；点击宠物下方箭头可折叠">
      <NSwitch aria-label="显示任务浮窗" :disabled="disabled" :value="pref?.showCapsule!==false"
        @update:value="value=>emit('edit',{showCapsule:value})"/>
    </PetRow>
    <PetRow :label="ranges.maxCapsuleRows.label" note="默认展示最新一条，移到浮窗上按此数量展开，其余折叠为「+N」">
      <NSlider ref="petRowsSlider" :value="current('maxCapsuleRows')" :disabled="disabled" :min="ranges.maxCapsuleRows.min" :max="ranges.maxCapsuleRows.max" :step="1"
        :tooltip="false" @update:value="slide('maxCapsuleRows',$event)"/>
      <output>{{ranges.maxCapsuleRows.text(current('maxCapsuleRows'))}}</output>
    </PetRow>
    <PetRow label="浮窗底色" note="按桌面壁纸深浅选择，浅色壁纸上推荐浅色">
      <GeneralChoice label="浮窗底色" :disabled="disabled" :current="pref?.blockTheme??'dark'"
        :values="themes.map(theme=>[theme,theme==='dark'?'深色':'浅色'] as const)" @change="theme=>emit('edit',{blockTheme:theme})"/>
    </PetRow>
    <PetRow label="任务顺序" :note="pref?.blockOrder?.length?'按拖动顺序显示，新任务追加在后面。':'自动按运行状态与开始时间排序。拖动浮窗中的任务可排序。'">
      <NButton v-if="pref?.blockOrder?.length" size="small" :disabled="disabled" @click="emit('edit',{blockOrder:[]})">恢复自动排序</NButton>
    </PetRow>
    <PetRow v-for="[id,label,note] in choices" :key="id" :label="label" :note="note">
      <NSwitch :aria-label="label" :disabled="disabled" :value="pref?.[id]!==false" @update:value="value=>emit('edit',{[id]:value})"/>
    </PetRow>
  </section>
</template>
