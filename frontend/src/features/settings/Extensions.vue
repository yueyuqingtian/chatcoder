<script setup lang="ts">
import SettingIcon from "../../design/atoms/SettingIcon.vue";
import { computed,ref,watch } from "vue";
import { NButton,NModal,NSwitch } from "naive-ui";
import type { NativeScope } from "../../native/scope";
import { useExtensions } from "../../native-desk/extensions";
import { CommunitySettings } from "../../installed/Community";
import { communityDesk } from "../../native-desk/community";
import { readLocalInventory } from "../../../../client/src/plugins/external";
import { Installed } from "../../plugins/installed";
import { homeChoices } from "../../native-desk/slots";
import { LocalExtensions } from "../../plugins/localExtensions";
import { Detail } from "../../installed/Detail";
import {CordisInventory} from "../../installed/CordisInventory";
import CordisDetail from "../../installed/CordisDetail.vue";
import {Repositories} from "../../installed/Repository";
import MarketImportDialog from "../../market/MarketImportDialog.vue";
import DatabaseSettings from "./DatabaseSettings.vue";
import { inspectorIn } from "../../plugins/harness/bridge";
import { harness } from "../../plugins/harness/entry";
import { useRuntime } from "../../app/runtime";
import { stored,persist } from "../../native/host";

const {scope}=defineProps<{scope:NativeScope}>();
const {slot,host,view,local,dshOpen,row,database,control,configuring,resource,cordis,repository,importForm}=useExtensions(scope);
const {view:cordisView,dialog:cordisDialog,sections:cordisSections}=cordis;
const runtime=useRuntime();
const show=ref(false),switching=ref(false),fault=ref("");
const inspector=computed(()=>runtime.render.view("harness.manifest"));
const pref="chatcoder.harness.inspect";
async function toggle(value:boolean){
  if(switching.value||!!inspector.value===value)return;
  switching.value=true;fault.value="";
  try{
    if(value)await runtime.install(harness.manifest.id,[harness]);
    else runtime.manager.stop(harness.manifest.id);
    persist(pref,String(value));
  }catch{fault.value="兼容检查组件暂不可用，其他拓展仍可使用。";}
  finally{switching.value=false;}
}
function open(){show.value=true;if(stored(pref)!=="false")void toggle(true);}
// plan-20261217-kernel：命令只消费一次，直接打开设置页不重放上一次的选择。
watch(()=>inspectorIn(runtime.render)?.requested,requested=>{
  if(!requested||scope.route!=="settings"||scope.settingsTab!=="extensions")return;
  inspectorIn(runtime.render)?.dismiss();
  open();
},{immediate:true});
</script>
<template>
  <div class="inst-page">
    <Teleport to="#native-page-actions" defer>
      <div class="actions">

        <NButton size="small" @click="host.market"><SettingIcon name="codeSandbox"/>市场</NButton>
      </div>
    </Teleport>
    <div class="wb-installed-port">
      <Installed :view="view" :host="host">
        <template #community><CommunitySettings :desk="communityDesk()"/></template>
      </Installed>
    </div>
    <Teleport v-if="slot&&dshOpen" :to="slot"><CordisInventory :view="cordisView" :sections="cordisSections()"/></Teleport>
    <Teleport v-if="slot&&local" :to="slot"><LocalExtensions :choices="homeChoices()" :inspect="readLocalInventory"/></Teleport>
    <DatabaseSettings v-if="database" :scope="scope" :control="control" @close="configuring=undefined"/>
    <Detail v-if="row" :key="row.key" :item="resource(row)"/>
    <CordisDetail v-if="cordisDialog" v-bind="cordisDialog"/>
    <Repositories v-if="repository" :view="repository"/>
    <MarketImportDialog v-if="importForm" :key="importForm.which" :form="importForm"/>
    <NModal v-model:show="show" preset="card" title="DeepSeek Harness 兼容检查" class="inspection">
      <div class="toggle"><span>启用清单检查</span><NSwitch :value="!!inspector" :loading="switching" aria-label="启用清单检查" @update:value="toggle"/></div>
      <p v-if="fault" role="alert">{{fault}}</p>
      <component :is="inspector" v-if="show&&inspector"/>
    </NModal>
  </div>
</template>

<style scoped>
.actions,.toggle {display:flex;align-items:center;flex-wrap:wrap;gap:4px}
.actions {min-width:0;max-width:100%;justify-content:flex-end}
.toggle {justify-content:space-between;margin-bottom:12px;line-height:1.5}
:global(.inspection.n-card) {width:min(560px,calc(100vw - 24px));max-height:calc(100dvh - 24px)}
:global(.inspection .n-card-content) {min-width:0;min-height:0;overflow:auto}
</style>
