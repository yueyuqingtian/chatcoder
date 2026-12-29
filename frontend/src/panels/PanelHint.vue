<script setup lang="ts">
import { inject,ref,watch } from "vue";
import { NTooltip } from "naive-ui";
import { menuVisible } from "./menuState";

const props=withDefaults(defineProps<{label:string;delay?:number;placement?:"bottom"|"top"}>(),{delay:400,placement:"bottom"});
const covered=inject(menuVisible,ref(false));
const shown=ref(false);
let dismissedAt=-Infinity;
watch(covered,active=>{
  shown.value=false;
  if(!active)dismissedAt=performance.now();
});
function update(next:boolean){
  // 菜单打开时，触发器可能还有未到期的悬停计时器。关闭后不接受原来的迟到事件。
  shown.value=next&&!covered.value&&performance.now()-dismissedAt>=props.delay;
}
</script>

<template>
  <NTooltip :show="shown" :delay="delay" :placement="placement" :disabled="covered" :duration="0"
    :animated="!covered" :keep-alive-on-hover="false" @update:show="update"
    :style="{maxWidth:'min(400px,82vw)',overflowWrap:'anywhere',pointerEvents:'none',visibility:covered?'hidden':undefined}"
    :content-style="{pointerEvents:'none'}" :arrow-style="{pointerEvents:'none'}">
    <template #trigger><slot/></template>
    {{label}}
  </NTooltip>
</template>
