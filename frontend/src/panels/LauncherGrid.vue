<script setup lang="ts">
import { computed,useSlots,type VNode } from "vue";
import { NButton } from "naive-ui";
import { useEnglish } from "../theme";
import Glyph from "../design/atoms/Glyph.vue";
import PanelIcon from "./PanelIcon.vue";
import PanelHint from "./PanelHint.vue";
import type { Entry,Launcher } from "./Hub";

const p=defineProps<{model:Launcher;override?:(model:Launcher)=>VNode[]}>();
const slots=useSlots(),en=useEnglish();
const tiles=computed<Entry[]>(()=>[...p.model.entries,{
  id:"microapp",title:en.value?"Apps":"微应用",
  desc:p.model.open?(en.value?"Close list":"收起列表"):(en.value?"Show installed apps":"展开已装微应用列表"),
  onPick:p.model.toggle
}]);
// 仅兼容旧宿主已审核的自定义启动栏槽。原生路径直接使用下方模板。
const Override=()=>p.override?.({...p.model,
  manage:slots.manage?()=>slots.manage!()[0]:p.model.manage,
  editor:slots.editor?()=>slots.editor!()[0]:p.model.editor
});
// Naive UI 将这些原生属性透传到按钮根节点，不改既有键盘移动及辅助说明语义。
function tileAttrs(item:Entry){
  return {
    "aria-label":item.title,
    "aria-description":item.desc,
    "aria-keyshortcuts":p.model.move&&!["files","microapp","subagent"].includes(item.id)?"Alt+ArrowUp Alt+ArrowDown":undefined,
    onKeydown:(event:KeyboardEvent)=>p.model.move?.(event,item.id),
  };
}
</script>

<template>
  <Override v-if="override"/>
  <template v-else>
    <div class="rp-launch-head">
      <h2 class="rp-launch-title">{{ model.title }}</h2>
      <slot name="manage"><component :is="model.manage" v-if="model.manage"/></slot>
      <div v-if="!$slots.editor&&!model.editor" class="rp-launch-sub">{{ model.subtitle }}</div>
    </div>
    <slot name="editor">
      <component :is="model.editor" v-if="model.editor"/>
      <div v-else class="rp-launch-list wb-launch-grid">
        <PanelHint v-for="item in tiles" :key="item.id" :label="item.desc">
          <NButton class="rp-launch-tile" quaternary
            :class="{'is-app':item.id==='microapp','is-open':item.id==='microapp'&&model.open}"
            :aria-expanded="item.id==='microapp'?model.open:undefined" :aria-controls="item.id==='microapp'&&model.open?model.target:undefined"
            v-bind="tileAttrs(item)" :data-panel-key="item.id" @click="item.onPick()">
            <span class="rp-launch-ic"><PanelIcon :id="item.id" :size="18"/></span>
            <span class="rp-launch-name">{{ item.title }}</span>
            <template v-if="item.id==='microapp'">
              <span class="rp-apps-chevron"><Glyph :size="13" path="m5 9 7 7 7-7"/></span>
              <span v-if="model.count>0" class="rp-launch-tag">{{ model.count }}</span>
            </template>
            <template v-else>
              <span v-if="item.desc" class="rp-launch-desc" aria-hidden="true">{{ item.desc }}</span>
              <span class="rp-launch-enter" aria-hidden="true"><Glyph :size="15" path="M5 19 18 6M7 6h11v11"/></span>
            </template>
          </NButton>
        </PanelHint>
      </div>
    </slot>
    <div v-if="model.receipt" class="wb-guide-receipt" role="status">{{model.receipt??""}}</div>
  </template>
</template>
