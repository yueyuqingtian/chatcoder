<script setup lang="ts">
import { computed, nextTick, useTemplateRef, watch, onMounted, onBeforeUnmount } from "vue";
import { NButton } from "naive-ui";
import { active } from "../../native-inspector/catalog";
import {useRuntime} from "../../app/runtime";
import type { NativeScope } from "../../native/scope";
import Glyph from "../../design/atoms/Glyph.vue";
import Boundary from "./Boundary.vue";
import {pageDescription} from "./pageDescriptions";
import "./settingsParity.css";

const {scope}=defineProps<{scope:NativeScope}>();
const key=computed(()=>active(scope));
const {render}=useRuntime();
const anchor=useTemplateRef<HTMLElement>("anchor");
const scroller=useTemplateRef<HTMLElement>("scroller");
const scrollPositions=new Map<string,number>();
const fill=computed(()=>["models","memory","extensions"].includes(key.value));
function rememberScroll(){
  const el=scroller.value;
  if(el&&!fill.value)scrollPositions.set(key.value,el.scrollTop);
}
onBeforeUnmount(()=>scrollPositions.clear());
const width=computed(()=>key.value==="usage"?"is-xwide":["models","extensions","subagents","policy","playground"].includes(key.value)?"is-wide":"");
const view=computed(()=>render.view("settings."+key.value));
const subtitle=computed(()=>pageDescription(key.value,scope.language)??scope.t("settings.ps."+key.value));
const identity=computed(()=>key.value+":"+scope.language);
function enter(){
  const target=key.value;
  // plan-20261217-kernel：等待旧触发器卸载，不从目录、抽屉或输入框抢焦点。
  void nextTick(()=>{
    const el=anchor.value;
    if(!el?.isConnected||scope.route!=="settings"||scope.commands||target!==key.value||
       el.closest("[inert],[hidden]")||document.activeElement!==document.body)return;
    if(!document.querySelector(".n-modal,[aria-modal=true],[role=dialog]"))el.focus({preventScroll:true});
  });
}
onMounted(enter);
watch(key,(next)=>{
  enter();
  const saved=scrollPositions.get(next)??0;
  void nextTick(()=>requestAnimationFrame(()=>{
    if(key.value===next&&scroller.value&&!fill.value)scroller.value.scrollTop=saved;
  }));
},{flush:"post"});
</script>

<template>
  <div class="settings-tex-host" :data-active-setting="key">
    <div :key="key" class="ui-page-transition dir-left" style="--pt-dist:calc(6px * var(--motion-dist, 1))">
      <div ref="scroller" class="ui-page" :class="{'is-fill':fill}" @scroll.passive="rememberScroll">
        <div class="ui-page-inner" :class="[width,{'is-fill':fill}]">
          <div class="ui-page-head">
            <div class="ui-page-heading">
              <span class="ui-page-symbol" aria-hidden="true"><Glyph :name="key" :size="24"/></span>
              <div style="min-width:0">
                <h1 ref="anchor" class="ui-page-title" tabindex="-1">{{view?scope.t("settings.pt."+key):"该设置页不可用"}}</h1>
                <div v-if="view && subtitle" class="ui-page-subtitle">{{subtitle}}</div>
              </div>
            </div>
            <div id="native-page-actions" class="ui-page-head-actions"/>
          </div>
          <div class="ui-page-cards">
            <Boundary v-if="view" :key="identity" :en="scope.language==='en'" :from-general="key==='general'"
                      @navigate="scope.openSettings(key==='general'?'appearance':'general')"><component :is="view" :scope="scope"/></Boundary>
            <div v-else role="alert"><NButton @click="scope.openSettings('general')">返回常规设置</NButton></div>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>
