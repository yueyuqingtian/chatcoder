<script setup lang="ts">
import { onBeforeUnmount,onErrorCaptured,provide,ref,shallowRef } from "vue";
import { NButton } from "naive-ui";
import { WorkbenchTheme } from "../theme";
import { boot,runtimeKey,type Runtime } from "./runtime";
import {bootProfile} from "../core-plugins/bootProfile";
import Pending from "./Pending.vue";
import type { Component } from "vue";

const failed=ref(false);
const frame=shallowRef<Component>();
let generation=0;
let current:Runtime|undefined;
// plan-20261217-kernel：provide 必须在 setup 同步期完成，异步启动成功后才允许创建工作台。
provide(runtimeKey,{
  get manager(){return ready().manager;},
  get render(){return ready().render;},
  install:(...args)=>ready().install(...args),
  select:(...args)=>ready().select(...args),
  close:()=>current?.close(),
});
function ready(){
  if(!current)throw Error("核心组件初始化失败");
  return current;
}
function release(){
  ++generation;frame.value=undefined;current?.close();current=undefined;
}
async function start(){
  release();failed.value=false;
  const ticket=generation;
  try{
    const runtime=await boot();
    if(generation!==ticket){runtime.close();return;}
    current=runtime;
    const [{builtinViews,optionalViews},module]=await Promise.all([import("../plugins/workbench"),import("./Workbench.vue")]);
    if(generation!==ticket)return;
    const unavailable=await bootProfile(runtime.manager,builtinViews,optionalViews,()=>generation===ticket);
    if(unavailable.length)console.warn("工作台部分可选能力未启用",unavailable);
    if(generation===ticket)frame.value=module.default;
  }catch{
    if(generation===ticket){release();failed.value=true;}
  }
}
onErrorCaptured(()=>{release();failed.value=true;return false;});
onBeforeUnmount(release);
void start();
</script>

<template>
  <WorkbenchTheme>
    <section v-if="failed" role="alert" class="failure">
      <h1>工作台启动失败</h1>
      <p>无法加载必要组件，可以重新尝试。</p>
      <NButton @click="start">重试</NButton>
    </section>
    <component :is="frame" v-else-if="frame"/>
    <div v-else class="startup-stage"><Pending/></div>
  </WorkbenchTheme>
</template>

<style scoped>
/* Workbench 挂载前，此槽就是整个可用内容区；不改侧栏和其他插件的占位。 */
.startup-stage {display:grid;place-items:center;min-block-size:100dvb}
.failure {align-self:center;margin:auto;max-width:32em;padding:24px;line-height:1.6}
.failure h1 {font-size:1.25rem}
</style>
