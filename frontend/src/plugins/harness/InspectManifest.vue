<script setup lang="ts">
import { computed,onBeforeUnmount,ref,shallowRef } from "vue";
import { NButton } from "naive-ui";
import { useRuntime } from "../../app/runtime";
import { inspectorIn } from "./bridge";
import { inspectFile,type Inspection } from "./file";
import ManifestReport from "./ManifestReport.vue";

const runtime=useRuntime();
const inspector=computed(()=>inspectorIn(runtime.render));
const file=ref<HTMLInputElement>();
const current=shallowRef<Inspection>();
const error=ref("");
let dispose:(()=>void)|undefined;
function clear(){
  dispose?.();
  dispose=undefined;
  current.value=undefined;
  error.value="";
}
onBeforeUnmount(clear);
function inspect(e:Event){
  const input=e.target as HTMLInputElement;
  const source=input.files?.[0],owner=inspector.value;
  input.value="";
  if(!source||!owner||owner.signal.aborted)return;
  clear();
  dispose=inspectFile(source,owner.signal,state=>{current.value=state;});
}
function run(id:"pick"|"clear"){
  if(!inspector.value?.toolbar.run(id,{pick:()=>file.value?.click(),clear}))
    error.value="清单操作暂不可用，请重新打开检查窗。";
}
function toggle(){
  const active=inspector.value;
  if(!active)return;
  try{active.setShortcut(!active.enabled);error.value="";}
  catch{error.value="快捷命令不可用，仍可手动选择清单。";}
}
</script>

<template>
  <section v-if="inspector" class="report">
    <p>选择插件的 package.json，对照两个版本检查声明。文件只在本机读取，不会上传、安装或执行。</p>
    <input ref="file" type="file" hidden accept="application/json,.json" @change="inspect"/>
    <div class="toolbar" role="group" aria-label="清单操作">
      <NButton v-for="button in inspector.toolbar.rows" :key="button.id" size="small"
        :type="button.primary?'primary':'default'" :disabled="button.id==='clear'&&!current"
        @click="run(button.id)">{{ button.label }}</NButton>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="current?.status==='failed'" role="alert">{{ current.failure?.message }}</p>
    <p v-else-if="current?.status==='loading'" role="status">正在读取清单…</p>
    <ManifestReport v-else-if="current?.status==='live'&&current.value" :report="current.value"/>
    <div class="shortcut">
      <div>
        <div><kbd>Ctrl + K</kbd> <code>/harness</code></div>
        <p>用命令打开检查窗。仅本窗口有效，不会发送消息。</p>
      </div>
      <NButton size="small" :aria-pressed="inspector.enabled" @click="toggle">
        {{ inspector.enabled?"撤回快捷命令":"启用快捷命令" }}
      </NButton>
    </div>
  </section>
</template>

<style scoped>
.report {display:grid;grid-template-columns:minmax(0,1fr);gap:14px;min-width:0;line-height:1.6;overflow-wrap:anywhere}
.report p {margin:0}
.toolbar,.shortcut {display:flex;flex-wrap:wrap;align-items:center;gap:8px}
.shortcut {justify-content:space-between;border-top:1px solid var(--border);padding-top:12px}
.shortcut>div {flex:1 1 240px;min-width:0}
.shortcut p {font-size:.93em;color:var(--text-2);margin-top:4px}
kbd,code {font-family:var(--font-mono);font-size:.94em}
kbd {border-radius:4px;border:1px solid var(--border);padding:1px 4px;margin-inline-end:4px}
</style>
