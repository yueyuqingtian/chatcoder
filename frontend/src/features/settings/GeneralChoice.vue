<script setup lang="ts" generic="T extends string | number">
import {onBeforeUnmount,onMounted,ref,useTemplateRef,watch} from "vue";
import Glyph from "../../design/atoms/Glyph.vue";
import {iconGlyph} from "../../design/glyph";
const props=defineProps<{label:string;icons?:Partial<Record<T,string>>;appearance?:boolean;current:T;values:readonly (readonly [T,string])[];size?:"sm"|"md";disabled?:boolean;counts?:Partial<Record<T,number|string>>}>();
const emit=defineEmits<{change:[value:T]}>();
const root=useTemplateRef<HTMLElement>("root");
const thumb=ref<{transform:string;width:string}>();
let observer:ResizeObserver|undefined;
function measure(){
  const el=root.value?.querySelector<HTMLElement>(".is-active");
  if(!el){thumb.value=undefined;return;}
  const transform="translateX("+el.offsetLeft+"px)",width=el.offsetWidth+"px";
  if(thumb.value?.transform!==transform||thumb.value.width!==width)thumb.value={transform,width};
}
function observe(){
  observer?.disconnect();
  if(root.value){
    observer?.observe(root.value);
    root.value.querySelectorAll("button").forEach(el=>observer?.observe(el));
  }
  measure();
}
onMounted(()=>{observer=new ResizeObserver(measure);observe();});
onBeforeUnmount(()=>observer?.disconnect());
watch(()=>props.current,()=>{
  measure();
  const box=root.value,active=box?.querySelector<HTMLElement>(".is-active");
  if(!box||!active||box.scrollWidth<=box.clientWidth)return;
  const start=active.offsetLeft,end=start+active.offsetWidth;
  if(start<box.scrollLeft)box.scrollLeft=start;
  else if(end>box.scrollLeft+box.clientWidth)box.scrollLeft=end-box.clientWidth;
},{flush:"post"});
watch(()=>props.values,observe,{flush:"post"});
function navigate(e:KeyboardEvent){
  if(props.disabled||e.altKey||e.ctrlKey||e.metaKey||e.isComposing)return;
  const buttons=root.value?.querySelectorAll("button");
  if(!buttons?.length)return;
  const i=Array.from(buttons).indexOf(e.target as HTMLButtonElement),n=buttons.length;
  const next=e.key==="Home"?0:e.key==="End"?n-1:e.key==="ArrowLeft"?(i+n-1)%n:e.key==="ArrowRight"?(i+1)%n:-1;
  if(next<0)return;
  e.preventDefault();
  buttons[next].focus({preventScroll:true});
  if(root.value&&root.value.scrollWidth>root.value.clientWidth)buttons[next].scrollIntoView({block:"nearest",inline:"nearest"});
  buttons[next].click();
}
const Sun=()=>iconGlyph("sun"),Moon=()=>iconGlyph("moon");
</script>
<template>
  <div ref="root" class="ui-seg" :class="'seg-'+(size??'sm')" role="tablist" :aria-label="label" @keydown="navigate">
    <span v-if="thumb" class="ui-seg-thumb" aria-hidden="true" :style="thumb"/>
    <button v-for="[id,text] in values" :key="id" type="button" class="ui-seg-item" :class="{'is-active':id===current}"
      role="tab" :disabled="disabled" :tabindex="id===current?0:-1" :aria-selected="id===current" :data-value="id" @click="id!==current&&emit('change',id)">
      <Glyph v-if="icons?.[id]" :path="icons[id]" :size="15"/>
      <template v-if="appearance&&label==='主题模式'"><Sun v-if="id==='light'"/><Moon v-else/></template>
      <span class="ui-seg-label">{{text}}</span><span v-if="counts?.[id]!=null" class="ui-seg-count">{{counts[id]}}</span>
    </button>
  </div>
</template>
