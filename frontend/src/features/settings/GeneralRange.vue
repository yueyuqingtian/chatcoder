<script setup lang="ts">
import {computed} from "vue";
import {NSlider} from "naive-ui";
const p=defineProps<{label:string;value:number;percent?:boolean}>();
const emit=defineEmits<{change:[value:number]}>();
const display=computed(()=>p.percent?Math.round(p.value*100):p.value);
function change(v:number|number[]){if(typeof v==="number")emit("change",p.percent?v/100:v);}
</script>
<template>
  <div class="ui-slider-row">
    <div class="ui-slider-root"><NSlider :tooltip="false" :value="display" :min="percent?50:0" :max="percent?95:2" :step="percent?5:0.05"
      :aria-label="label" @update:value="change"/></div>
    <span class="ui-slider-value">{{percent?display+"%":value.toFixed(2)}}</span>
  </div>
</template>
