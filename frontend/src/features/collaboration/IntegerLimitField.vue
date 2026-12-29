<script setup lang="ts">
import {computed,onBeforeUnmount,ref,watch} from "vue";
import {NInput,NSlider} from "naive-ui";
import {parseLimit} from "../../core/collaboration";
const props=defineProps<{modelValue:number;bounds:[number,number];presets:readonly number[];label:string;unit:string;disabled?:boolean}>();
const emit=defineEmits<{"update:modelValue":[value:number]}>();
const raw=ref(String(props.modelValue)),editing=ref(false),composing=ref(false);
const value=computed(()=>parseLimit(raw.value,...props.bounds));
let timer:number|undefined;
function flush(){
  window.clearTimeout(timer);
  if(!props.disabled&&!composing.value&&value.value!==undefined&&value.value!==props.modelValue)emit("update:modelValue",value.value);
}
function change(v:string){
  raw.value=v;window.clearTimeout(timer);
  if(!composing.value&&value.value!==undefined)timer=window.setTimeout(flush,300);
}
// plan-co25-1 滑块只用于常用档位，精确输入不按最近档位取整。拖动连续变化也合并保存。
const steps=computed(()=>[...new Set([props.bounds[0],...props.presets,props.bounds[1]])]
  .filter(n=>n>=props.bounds[0]&&n<=props.bounds[1]).sort((a,b)=>a-b));
const position=computed(()=>{
  const n=value.value??props.modelValue;
  const i=steps.value.findIndex(x=>x>=n);
  if(i<0)return steps.value.length-1;
  if(!i||steps.value[i]===n)return i;
  const start=steps.value[i-1];
  return i-1+(n-start)/(steps.value[i]-start);
});
function slide(index:number|number[]){
  if(typeof index==="number"&&!props.disabled)change(String(steps.value[Math.round(index)]));
}
function keys(e:KeyboardEvent){
  if(e.isComposing)return;
  if(e.key==="Enter"){e.preventDefault();flush();}
  if(e.key==="ArrowUp"||e.key==="ArrowDown"){
    e.preventDefault();
    change(String(Math.min(props.bounds[1],Math.max(props.bounds[0],(value.value??props.modelValue)+(e.key==="ArrowUp"?1:-1)))));
  }
}
watch(()=>props.modelValue,n=>{if(!editing.value&&value.value!==undefined)raw.value=String(n);});
onBeforeUnmount(flush);
</script>
<template>
  <div class="cc-limit" @compositionstart="composing=true" @compositionend="composing=false;change(raw)">
    <div class="co2-range">
      <div class="ui-slider-root">
        <NSlider :value="position" :min="0" :max="steps.length-1" :step="1" :tooltip="false"
          :aria-label="label+'常用值'" :aria-valuetext="(value??modelValue)+' '+unit" :disabled="disabled" @update:value="slide"/>
      </div>
      <NInput :value="raw" :disabled="disabled" :status="value===undefined?'error':undefined"
        :input-props="{'aria-label':label,inputmode:'numeric'}" @update:value="change" @keydown="keys"
        @focus="editing=true" @blur="editing=false;flush()">
        <template #suffix>{{unit}}</template>
      </NInput>
    </div>
    <small v-if="value===undefined" role="alert">请输入 {{bounds[0]}} 至 {{bounds[1]}} 的整数<button type="button" class="btn btn-ghost btn-sm" @click="raw=String(modelValue)">恢复原值</button></small>
  </div>
</template>
<style scoped>
.cc-limit {width:min(100%,256px);line-height:1.55}
.co2-range {display:flex;align-items:center;gap:12px;min-width:0}
.co2-range .ui-slider-root {flex:1;min-width:64px}
.co2-range .n-input {width:118px;flex:none;font-variant-numeric:tabular-nums}
.co2-range :deep(input) {text-align:end}
.cc-limit small {display:block;margin-top:4px}
</style>
