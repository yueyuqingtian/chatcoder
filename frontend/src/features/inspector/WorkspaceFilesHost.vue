<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { NativeScope } from "../../native/scope";
import type { TabKey } from "../../panels/Hub";
import type { Destination, Launch } from "../../native-inspector/link";
import { beginSavedHistoryDiff,closeSavedHistoryDiff,savedHistoryView } from "../../native-inspector/savedHistoryDiff";
import { clearTurnFileReview,turnFileReviewView } from "../../native-inspector/turnFileReview";
import FilesPanel from "./FilesPanel.vue";
import SavedHistoryDiffView from "./SavedHistoryDiffView.vue";
import TurnFileDiffView from "./TurnFileDiffView.vue";

const props=defineProps<{
  scope:NativeScope;kind:TabKey;owner:{sessionId:number|null;projectId:number|null};
  visible?:boolean;cwd?:string;request?:Destination;launch:Launch;
}>();
const history=savedHistoryView(props.scope);
const review=turnFileReviewView(props.scope);
const normalCreated=ref(!history.value);
const owned=computed(()=>props.owner.sessionId===props.scope.sessionId&&props.owner.projectId===props.scope.projectId);
const root=ref<HTMLElement>();
let pixels:ResizeObserver|undefined;
const showing=computed(()=>owned.value?history.value:null);
const reviewing=computed(()=>owned.value&&!showing.value?review.value:null);
// 未激活的文件标签不复读历史路径；关闭标签或切路由也不保留迟到差异。
watch(()=>props.visible,visible=>{
  if(visible===false&&showing.value) closeSavedHistoryDiff(props.scope,showing.value.serial);
});
function actualVisible(){
  const slot=root.value;
  if(!owned.value||props.visible===false||!slot||slot.closest("[inert]")||!slot.getClientRects().length)return false;
  const pane=slot.closest(".app-pane-right") ?? slot;
  const rect=pane.getBoundingClientRect();
  return rect.width>0&&rect.height>0&&getComputedStyle(pane).visibility!=="hidden";
}
function beginVisible(){
  const state=showing.value;
  if(state) beginSavedHistoryDiff(props.scope,state.serial,actualVisible);
}
watch([showing,reviewing,()=>props.visible],()=>{
  if(!showing.value)normalCreated.value=true;
  void nextTick(beginVisible);
});
onMounted(()=>{
  const slot=root.value;
  if(slot){pixels=new ResizeObserver(beginVisible);pixels.observe(slot.closest(".app-pane-right")??slot);}
  beginVisible();
});
onBeforeUnmount(()=>{
  pixels?.disconnect();
  if(showing.value) closeSavedHistoryDiff(props.scope,showing.value.serial);
});
function back(serial:number){
  if(!closeSavedHistoryDiff(props.scope,serial))return;
  void nextTick(()=>{
    if(owned.value&&props.visible!==false&&!showing.value)
      root.value?.querySelector<HTMLElement>('[role="tree"]')?.focus({preventScroll:true});
  });
}
function backReview(){
  clearTurnFileReview(props.scope);
}
function openReviewContent(path:string){
  clearTurnFileReview(props.scope);
  props.launch("files",{path});
}
</script>

<template>
  <div ref="root" class="saved-history-file-slot">
    <SavedHistoryDiffView v-if="showing" :key="showing.serial" :scope="scope" :view="showing" @back="back"/>
    <TurnFileDiffView v-else-if="reviewing" :key="'rev:'+reviewing.serial" :scope="scope" :view="reviewing" @back="backReview" @content="openReviewContent"/>
    <FilesPanel v-if="normalCreated" v-show="!showing && !reviewing" v-bind="props" :history-paused="!!showing || !!reviewing"/>
  </div>
</template>

<style scoped>
.saved-history-file-slot{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;height:100%}
</style>
