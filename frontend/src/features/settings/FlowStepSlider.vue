<script setup lang="ts">
import {computed,onBeforeUnmount,ref} from "vue";
const props=defineProps<{config:{
  value:number;"aria-label":string;
  options:{value:number;label:string;disabled:boolean}[];
  onUpdateValue:(value:number)=>void;
}}>();
const inset=11;
const max=computed(()=>props.config.options.length-1);
const index=computed(()=>Math.max(0,props.config.options.findIndex(v=>v.value===props.config.value)));
const drag=ref<number>(),jump=ref(false),tick=ref(0);
const shown=computed(()=>drag.value??index.value),near=computed(()=>Math.round(shown.value));
let timer:number|undefined,pointer:number|undefined;
onBeforeUnmount(()=>clearTimeout(timer));
function choose(i:number){
  const option=props.config.options[i];
  if(option&&!option.disabled&&option.value!==props.config.value){
    tick.value++;
    props.config.onUpdateValue(option.value);
  }
}
function move(e:PointerEvent){
  if(pointer!==e.pointerId)return;
  const rect=(e.currentTarget as HTMLElement).getBoundingClientRect();
  drag.value=Math.max(0,Math.min(1,(e.clientX-rect.left-inset)/Math.max(1,rect.width-inset*2)))*max.value;
  choose(near.value);
}
function start(e:PointerEvent){
  if(e.button!==0||pointer!==undefined)return;
  (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  pointer=e.pointerId;
  jump.value=true;
  clearTimeout(timer);
  timer=window.setTimeout(()=>jump.value=false,160);
  move(e);
}
function finish(e:PointerEvent){
  if(e.pointerId!==pointer)return;
  pointer=undefined;
  drag.value=undefined;
  jump.value=false;
}
function key(e:KeyboardEvent){
  if(e.isComposing||e.altKey||e.ctrlKey||e.metaKey)return;
  const i=index.value;
  const target=["ArrowRight","ArrowUp","PageUp"].includes(e.key)?i+1:
    ["ArrowLeft","ArrowDown","PageDown"].includes(e.key)?i-1:
    e.key==="Home"?props.config.options.findIndex(v=>!v.disabled):e.key==="End"?max.value:null;
  if(target===null)return;
  e.preventDefault();
  choose(target);
}
</script>
<template>
  <div class="ui-step wf-step-slider" :class="{'is-dragging':drag!==undefined,'is-jump':jump}"
    :style="{'--th':inset+'px','--pos':shown,'--n1':Math.max(1,max)}">
    <div class="ui-step-slider" @pointerdown="start" @pointermove="move" @pointerup="finish" @pointercancel="finish" @lostpointercapture="finish">
      <div class="ui-step-track">
        <span class="ui-step-range"/>
        <span v-for="(step,i) in config.options" :key="step.value" class="ui-step-stop" aria-hidden="true"
          :class="{'is-on':i<=shown+.001,'is-near':i===near}" :style="{'--p':i/max}"/>
      </div>
      <span class="ui-step-thumb" tabindex="0" role="slider" aria-orientation="horizontal" :aria-label="config['aria-label']"
        :aria-valuemin="0" :aria-valuemax="max" :aria-valuenow="index" :aria-valuetext="config.options[near]?.label" @keydown="key">
        <span :key="tick" class="ui-step-core" :data-hit="tick?1:0"/>
      </span>
    </div>
    <div class="ui-step-labels">
      <button v-for="(step,i) in config.options" :key="step.value" type="button" tabindex="-1" class="ui-step-tick"
        :class="{'is-active':i===near}" :style="{'--p':i/max}" :disabled="step.disabled" @click="choose(i)">{{step.label}}</button>
    </div>
  </div>
</template>
