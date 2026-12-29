<script setup lang="ts">
import { ref } from "vue";
import { NButton,NDropdown } from "naive-ui";
import InspectorAddMenu from "./InspectorAddMenu.vue";
import InspectorLauncher from "./InspectorLauncher.vue";
import { useInspector } from "../../native-inspector/inspector";
import type { NativeScope } from "../../native/scope";
import Glyph from "../../design/atoms/Glyph.vue";
import SurfaceBoundary from "../shell/SurfaceBoundary.vue";
import PanelTabs from "./PanelTabs.vue";

const tabsOverflow=ref(false);
const {scope:s}=defineProps<{scope:NativeScope}>();
const {open,close,name,list,active,selected,launcher,choices,mounted,launch,menu,toggleMenu}=useInspector(s);
</script>

<template>
  <div ref="root" class="right-panel" data-inspector-owned-root>
    <div class="rp-head">
      <PanelTabs :list="list" :active="active?selected:null" :scope="s" @activate="open" @close="close" @overflow="value=>{tabsOverflow=value;if(!value)toggleMenu('list',false)}"/>
      <div v-if="s.full && s.route==='chat' && s.sessionId!=null" class="rp-chat-dock"/>
      <div class="rp-head-actions">
        <NDropdown v-if="tabsOverflow && list.length" :show="menu==='list'" @update:show="toggleMenu('list',$event)" :options="list.map(t=>({key:t.key,label:t.title}))" trigger="click" @select="open">
          <NButton size="small" quaternary class="rp-hbtn" data-panel-overflow aria-haspopup="menu" :aria-expanded="menu==='list'" :aria-label="s.t('rp.all_tabs')"><Glyph path="m6 9 6 6 6-6"/></NButton>
        </NDropdown>
        <InspectorAddMenu :scope="s" :show="menu==='add'" :tools="launcher.entries" :recent="choices.filter(row=>row.key.startsWith('closed:'))"
          :open="open" :launch="launch" @show="toggleMenu('add',$event)"/>
        <!-- plan-20261219-visual-audit：与老版 RightPanel.tsx:619 对齐，「全屏 / 收起」统一收归右上角 WindowControls 控件坞，不再重复渲染第二组按钮 -->
      </div>
    </div>
    <div class="rp-content">
      <div v-if="s.panel&&!active" class="rp-launch">
        <div class="rp-launch-inner"><InspectorLauncher :key="s.projectId+':'+s.sessionId" :scope="s" :model="launcher" :launch="launch"/></div>
      </div>
      <div v-for="{tab,visible,view} of mounted" :key="tab.key" class="ni-frame" :class="{'rp-keepalive':!visible&&tab.id==='browser','ui-tab-enter':visible}"
        :data-panel-key="tab.id" :hidden="!visible&&tab.id!=='browser'" :inert="!visible" :aria-hidden="!visible||undefined" role="tabpanel" :aria-label="visible?name(tab.id):undefined">
        <SurfaceBoundary v-if="view" :area="tab.id" :en="s.language==='en'">
          <component :is="view" :scope="s" :kind="tab.id" :owner="tab.scopeId" :visible="visible"
            :cwd="tab.cwd" :request="tab.request" :launch="launch"/>
        </SurfaceBoundary>
        <p v-else role="alert">该工具已停用</p>
      </div>
    </div>
  </div>
</template>

<style scoped>
.right-panel {container:right-tools / inline-size;line-height:1.5;margin:1px;width:calc(100% - 2px);height:calc(100% - 2px)}
/* 仅已挂载的自有右栏：用真实边框让 Chromium 按缩放栅格化，不以固定1px子边距模拟。
   关闭、临时抽屉和其它壳组件沿用现有边界；弹层仍使用原传送目的地。 */
:global(.wb-shell[data-native-shell="vue"] .app-pane-right:not(.collapsed,.wb-inspector-drawer):has(> .right-panel[data-inspector-owned-root])) {
  box-sizing:border-box;
  border:1px solid var(--shell-border,var(--border)) !important;
}
.app-pane-right:not(.collapsed,.wb-inspector-drawer) > .right-panel[data-inspector-owned-root] {
  margin:0;width:100%;height:100%;
}
/* plan-1223-parity-fixes-1：石墨深色右栏与主区共用纯中性灰底，不再回落旧冷蓝 #181a20。 */
:root[data-theme="dark"][data-world="graphite"] .right-panel{
  --color-panel:var(--night-window,#1e1e1e);--bg-panel:var(--color-panel);background:var(--bg-panel)
}
/* plan-r0108-13：右栏圆角统一引用令牌 --r-lg（12px），避免硬编码像素值。 */
.app-pane-right > .right-panel[data-inspector-owned-root]{border-radius:var(--r-lg)!important}
.rp-head-actions {display:flex;gap:4px}
</style>
