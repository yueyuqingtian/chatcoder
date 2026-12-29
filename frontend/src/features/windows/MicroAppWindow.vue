<script setup lang="ts">
import DadaMascot from "../../design/DadaMascot.vue";
import {computed,onBeforeUnmount,ref,watch} from "vue";
import {NButton,NTooltip} from "naive-ui";
import {WorkbenchTheme} from "../../theme";
import Glyph from "../../design/atoms/Glyph.vue";
import {address} from "../../native/microappAddress";
import {getMicroAppWindowPort} from "../../ports/hostPort";

const params=new URLSearchParams(location.search);
const src=address(params);
const dark=matchMedia("(prefers-color-scheme: dark)");
const winPort=getMicroAppWindowPort();
const full=ref(false);
const reloadKey=ref(0);
const loadError=ref("");
const webviewEl=ref<HTMLElement|null>(null);
const canFull=winPort.canToggleFullscreen;
const canClose=typeof window.close==="function";
const sync=()=>document.documentElement.dataset.theme=dark.matches?"dark":"light";
sync();
dark.addEventListener("change",sync);
const off=winPort.onFullscreen(v=>{full.value=!!v;});
function onKey(e:KeyboardEvent){
  if(e.key==="Escape"&&full.value&&canFull){
    e.preventDefault();
    void winPort.toggleFullscreen();
  }
}
window.addEventListener("keydown",onKey);
onBeforeUnmount(()=>{off();dark.removeEventListener("change",sync);window.removeEventListener("keydown",onKey);});
const toggle=()=>winPort.toggleFullscreen();
const closeWindow=()=>{try{window.close();}catch{}};
function onFailLoad(e:Event&{isMainFrame?:boolean;errorCode?:number;errorDescription?:string}){
  if(e.isMainFrame===false||e.errorCode===-3)return;
  loadError.value=e.errorDescription?.trim()||`内嵌页加载失败 (${e.errorCode??"未知错误"})`;
}
function onGone(){
  loadError.value="微应用内嵌页已退出（未接入宿主窗口自动恢复，仅支持本地重新加载内嵌视图）。";
}
watch(webviewEl,(el,_,cleanup)=>{
  if(!el)return;
  el.addEventListener("did-fail-load",onFailLoad);
  el.addEventListener("render-process-gone",onGone);
  cleanup(()=>{
    el.removeEventListener("did-fail-load",onFailLoad);
    el.removeEventListener("render-process-gone",onGone);
  });
},{flush:"post"});
function retry(){
  loadError.value="";
  reloadKey.value++;
}
const label=computed(()=>full.value?"退出全屏":"全屏");
</script>

<template>
  <WorkbenchTheme>
    <div class="maw-root" data-native-microapp="vue">
      <webview v-if="src&&!loadError" ref="webviewEl" :key="reloadKey" partition="persist:microapp"
        :data-uid="params.get('uid')||''" :src="src" class="maw-frame"/>
      <div v-else-if="loadError" class="maw-empty" role="alert">
        <div class="maw-empty-title">微应用无法加载</div>
        <div class="maw-empty-desc">{{ loadError }}</div>
        <div class="maw-empty-desc">仅重装当前内嵌页；如独立窗口外壳异常，请关闭后从主窗口重新打开。</div>
        <div class="maw-empty-actions">
          <NButton size="small" @click="retry">重试</NButton>
          <NButton v-if="canClose" size="small" quaternary @click="closeWindow">关闭窗口</NButton>
        </div>
      </div>
      <div v-else class="maw-empty" role="status">
        <DadaMascot :size="56"/><div class="maw-empty-title">没有绑定微应用</div>
        <div class="maw-empty-desc">请从「设置 → 拓展」或右侧面板的微应用列表里重新打开。</div>
        <div v-if="canClose" class="maw-empty-actions">
          <NButton size="small" quaternary @click="closeWindow">关闭窗口</NButton>
        </div>
      </div>
      <div v-if="src&&!loadError&&canFull" class="maw-tools">
        <NTooltip placement="left" :delay="240">
          <template #trigger>
            <NButton size="small" class="maw-btn" quaternary :aria-label="label" :aria-pressed="full" @click="toggle">
              <Glyph :size="14" :path="full?'M9 3v6H3m18 0h-6V3M3 15h6v6m6 0v-6h6':'M3 9V3h6m6 0h6v6M3 15v6h6m6 0h6v-6'"/>
            </NButton>
          </template>
          {{params.get("name")||"微应用"}} · {{label}}{{full?' (Esc)':' (F11)'}}
        </NTooltip>
      </div>
    </div>
  </WorkbenchTheme>
</template>

<style scoped>
.maw-empty-actions {display:flex;gap:8px;justify-content:center;margin-top:8px}
</style>
