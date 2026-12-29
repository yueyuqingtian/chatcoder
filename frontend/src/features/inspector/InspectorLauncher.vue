<script setup lang="ts">
import { computed, onMounted, ref } from "vue";
import { NCollapseTransition } from "naive-ui";
import {useInspectorApps} from "./useInspectorApps";
import type { NativeScope } from "../../native/scope";
import type { Launch } from "../../native-inspector/link";
import type { Launcher } from "../../panels/Hub";
import PanelHint from "../../panels/PanelHint.vue";
import PanelIcon from "../../panels/PanelIcon.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";

const p=defineProps<{model:Launcher;scope:NativeScope;launch:Launch}>();
const open=ref(false);
const {apps,loading,failed,partial,load,pick,allowed}=useInspectorApps();
const en=computed(()=>p.scope.language==="en");
function toggle(){open.value=!open.value;if(open.value)void load(true);}

onMounted(()=>{void load();});
function create(){
  if(p.scope.addQuote?.("帮我创建一个微应用：",true))open.value=false;
  else p.scope.notify("请先打开会话。");
}
</script>

<template>
  <div class="rp-launch-head"><h2 class="rp-launch-title">{{model.title}}</h2><div class="rp-launch-sub">{{model.subtitle}}</div></div>
  <div class="rp-launch-list"><PanelHint v-for="entry in model.entries" :key="entry.id" :label="entry.desc"><button type="button" class="btn btn-ghost btn-lg rp-launch-tile" :aria-label="entry.title" v-bind="{'aria-description':entry.desc}" :data-panel-key="entry.id" @click="entry.onPick()"><span class="rp-launch-ic"><PanelIcon :id="entry.id" :size="18"/></span><span class="rp-launch-name">{{entry.title}}</span></button></PanelHint>
    <PanelHint :label="open?(en?'Close list':'收起列表'):(en?'Show installed apps':'展开已装微应用列表')"><button class="btn btn-ghost btn-lg rp-launch-tile is-app" type="button" data-panel-key="microapp" :class="{'is-open':open}" :aria-label="en?'Apps':'微应用'" :aria-expanded="open" :aria-controls="open?model.target:undefined" @click="toggle"><span class="rp-launch-ic"><PanelIcon id="microapp" :size="18"/></span><span class="rp-launch-name">{{en?'Apps':'微应用'}}</span><span class="rp-apps-chevron"><Glyph :size="13" path="m5 9 7 7 7-7"/></span><span v-if="apps.length>0" class="ui-badge bd-xs bd-soft rp-launch-tag">{{apps.length}}</span></button></PanelHint>
  </div>
  <NCollapseTransition :show="open">
    <div :id="model.target" :inert="!open" class="rp-apps" role="group" :aria-label="en?'Installed apps':'已装微应用'">
      <div v-if="loading" class="rp-apps-status">正在读取已装微应用</div>
      <div v-else-if="failed" class="rp-apps-empty">无法读取微应用清单
        <button class="btn btn-ghost btn-xs" @click="load(true)">重试</button>
      </div>
      <div v-else-if="!apps.length" class="rp-apps-empty">
        <span>还没有微应用</span>
        <span class="rp-apps-empty-actions">
          <button class="btn btn-subtle btn-xs" @click="create"><Glyph :path="GLYPHS.plus" :size="12"/>让 AI 创建</button>
          <button class="btn btn-ghost btn-xs" @click="scope.navigate('market')"><Glyph :path="GLYPHS.appstoreAdd" :size="12"/>去拓展里安装</button>
        </span>
      </div>
      <div v-if="partial" class="rp-apps-status" role="status">部分微应用清单未能读取。</div>
      <button v-for="app in apps" :key="(app.external?'ext:':'in:')+app.appId" :disabled="!allowed(app)" class="btn btn-ghost btn-md pop-item" @click="pick(app,scope,launch)">
        <span class="pop-item-icon"><Glyph :size="16" :path="GLYPHS.appstoreAdd"/></span><span class="pop-item-main"><span class="pop-item-title">{{app.name||app.appId}}</span><span class="pop-item-desc">v{{app.version}}</span></span>
      </button>
    </div>
  </NCollapseTransition>
</template>
