<script setup lang="ts">
import {computed,onBeforeUnmount,ref,watch} from "vue";
import {workDuration} from "../core/workDuration";
import DadaMascot from "../design/DadaMascot.vue";
const props=defineProps<{label:string;start?:number;en?:boolean;hidden?:boolean}>();
const now=ref(Date.now());
const waitLeft=ref<number|null>(null);
const retryRe=/^(.*?，)(\d+(?:\.\d+)?)(\s*秒后重试（\d+\/\d+）)$/;
let timer=0;
let deadline=0;

function syncWait(){
  const m=retryRe.exec(props.label);
  if(!m||props.hidden){waitLeft.value=null;deadline=0;return;}
  const secs=Number(m[2]);
  if(!Number.isFinite(secs)||secs<=0){waitLeft.value=null;deadline=0;return;}
  deadline=Date.now()+secs*1000;
  waitLeft.value=Math.ceil(secs);
}
function tick(){
  now.value=Date.now();
  if(deadline>0)waitLeft.value=Math.max(0,Math.ceil((deadline-now.value)/1000));
}
watch(()=>[props.label,props.hidden],()=>{
  syncWait();
  clearInterval(timer);
  if(!props.hidden&&(props.start||deadline>0)){
    now.value=Date.now();
    timer=window.setInterval(tick,1000);
  }
},{immediate:true});
onBeforeUnmount(()=>clearInterval(timer));

const shownLabel=computed(()=>{
  const m=retryRe.exec(props.label);
  if(!m||waitLeft.value===null)return props.label;
  return `${m[1]}${waitLeft.value}${m[3]}`;
});
</script>

<template>
  <div class="turn-status-line bottom-loader-line ntr-live-line" role="status" :aria-hidden="hidden" :aria-live="hidden?'off':'polite'">
    <span class="dada-loader-figure is-mini" aria-hidden="true" style="--dl-size:18px">
      <span class="dada-loader-shadow"/>
      <span class="dada-loader-hop"><DadaMascot variant="icon" :size="18" :blink="false"/></span>
    </span>
    <span class="thinking-block-status text-shine">{{shownLabel}}</span>
    <span v-if="start&&start>0" class="loader-worktime" aria-hidden="true">· {{en?"Worked for":"已工作"}} {{workDuration(Math.max(0,now-start),en)}}</span>
  </div>
</template>
