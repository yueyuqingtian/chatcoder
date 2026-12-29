<script setup lang="ts">
import { computed, onScopeDispose, ref, watchEffect } from "vue";
import type { TabBar,PanelTabView } from "../../panels/Hub";
import type { NativeScope } from "../../native/scope";
import PanelTabRows from "../../panels/PanelTabRows.vue";
import {browserState,sessionKey} from "../../../../client/src/store/browser.vanilla";
import {usePanelTabStrip} from "./usePanelTabStrip";
const {list,active,scope}=defineProps<{list:PanelTabView[];active:string|null;scope:NativeScope}>();
const emit=defineEmits<{activate:[key:string];close:[key:string];overflow:[value:boolean]}>();
const strip=ref<HTMLElement|null>(null), overflow=ref(false);
const {marker,wheel}=usePanelTabStrip(strip,()=>[list,active],value=>{overflow.value=value;emit("overflow",value);});
// 仅读既有浏览器会话，不由指示点创建标签或发起访问。聊天生成与浏览器操作互不代替。
const busy=ref(false);
function updateBusy(){
  const key=sessionKey(scope.sessionId??("project-"+(scope.projectId??"local")));
  busy.value=browserState.getState().sessions[key]?.agent.phase==="working";
}
watchEffect(updateBusy);
onScopeDispose(browserState.subscribe(updateBusy));
const model=computed<TabBar>(()=>({
  tabs:list,active,browserBusy:busy.value,empty:scope.t("rp.tabs_empty"),closeLabel:scope.t("rp.close_tab"),
  activate:key=>emit("activate",key),close:key=>emit("close",key)
}));
</script>

<template>
  <div ref="strip" class="rp-tabs" :class="{'is-overflow':overflow}" role="tablist" :aria-label="scope.t('rp.all_tabs')" @wheel="wheel">
    <span v-if="marker" class="rp-tab-ind" aria-hidden="true" :style="{transform:`translateX(${marker.x}px)`,width:marker.width+'px'}"/>
    <PanelTabRows :model="model"/>
  </div>
</template>

<style scoped>
/* 标签字样和关闭钮保留旧版间距；压窄后由具名容器规则紧凑显示。 */
.rp-tabs :deep(.rp-tab){gap:6px}
@container right-tools (max-width:384px){.rp-tabs :deep(.rp-tab){gap:4px}}
</style>
