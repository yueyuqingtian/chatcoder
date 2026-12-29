<script setup lang="ts">
import DadaEmpty from "../design/DadaEmpty.vue";
import {computed,onBeforeUnmount,onMounted,ref,watch} from "vue";
import {NButton,NDropdown,NInput,NPagination,type DropdownOption} from "naive-ui";
import {SettingChoice} from "../design-support/namedSelect";
import {groupPage,type InventoryActions,type InventoryView,type AddAction} from "../core/inventory";
import {focusIn} from "../design-support/scopeRail";

import {glyph} from "../design/glyph";
import MarketChoice from "../market/MarketChoice.vue";
import InstalledRow from "./InstalledRow.vue";
import "../plugins/installed.css";
import "../plugins/settingRows.css";
import "../market/market.css";
import "../design-support/installed-shelf.css";

const {host,view}=defineProps<{host:InventoryActions;view:InventoryView}>();
const types={plugin:"插件",skill:"技能",connector:"连接器",microapp:"微应用"};
const hints={
  all:"技能会自动匹配任务，连接器需先启用。微应用可在侧边面板打开。",
  plugin:"插件打包技能与连接器：技能随任务自动匹配，连接器需在列表中启用后才可用。",
  skill:"技能随任务自动匹配（AI 按描述与触发条件选用），也可在对话中用 / 引用。",
  connector:"市场插件的连接器随插件一起启停。第三方插件共用的工具连接器需单独启用。",
  microapp:"微应用装上即可用，没有启用开关：在对话里用 / 注入引用；外置微应用的界面在「拓展 → 微应用」里点卡片打开。",
};
const additions:[AddAction,string][]=[
  ["plugin","安装插件（目录 / Git）"],["skill","导入技能（本地目录 / md）"],
  ["repository","技能仓库（Git 同步导入）"],["connector","添加连接器（JSON 导入）"],
  ["scanSkills","扫描本机技能目录"],["scanMcp","扫描本机 MCP 配置"],["refresh","刷新列表"],
];
const main=ref<HTMLElement>(),slot=ref<HTMLElement>(),scroller=ref<HTMLElement>();
const page=ref(1),size=24;
const busy=computed(()=>view.loading||view.busy);
const tabs=computed(()=>view.tabs.map(tab=>({key:tab.key,label:tab.label+" "+tab.n})));
const list=computed(()=>groupPage(view.groups,page.value,size));
const searchable=computed(()=>!!(view.query||view.source));
const empty=computed(()=>!view.loading&&!view.issues&&!view.count&&!view.dsh);
const addOptions=computed<DropdownOption[]>(()=>additions.flatMap(([key,label],idx)=>{
  const item={key,label,disabled:busy.value};
  return idx===4||idx===6?[{type:"divider",key:"divider-"+idx},item]:[item];
}));
const missingSource=computed(()=>!!view.source&&!view.sources.includes(view.source));
const sourceOptions=computed(()=>[
  {value:"",label:"全部来源"},
  ...view.sources.map(source=>({label:source,value:source})),
  // 目录缺项（也可能是部分读取失败）不会自动扩大已选范围。
  ...(missingSource.value?[{label:view.source+"（本次目录未列出）",value:view.source,disabled:true}]:[]),
]);
onMounted(()=>host.target(slot.value||null));
onBeforeUnmount(()=>host.target(null));
watch(()=>[view.selection,view.query,view.source],()=>{page.value=1;scroller.value?.scrollTo({top:0,behavior:"instant"});});
watch(()=>view.count,count=>{page.value=Math.min(page.value,Math.max(1,Math.ceil(count/size)));});
function setSource(value:string){host.source(value);}
function clearQuery(){
  // 清除关键词不应顺带扩大已选来源的读取范围。
  host.query("");focusIn(main,".wb-installed-filter .n-input input");
}
function clear(){
  host.query("");host.source("");
  focusIn(main,".wb-installed-filter .n-input input");
}
function add(value:string){
  const item=additions.find(([key])=>key===value);
  if(item&&!busy.value)host.add(item[0]);
}
function focusList(){focusIn(scroller,"[data-entry] .wb-installed-item");}
function turn(value:number){page.value=value;focusList();}
</script>

<template>
  <div ref="main" class="wb-installed">
    <div class="ui-toolbar inst-toolbar wb-installed-toolbar">
      <MarketChoice label="按类型筛选" :items="tabs" :value="view.selection" @select="host.filter"/>
      <div class="wb-setting-actions wb-installed-filter">
        <SettingChoice v-if="view.sources.length>1||view.source" :config="{value:view.source,'aria-label':'按来源筛选',
          options:sourceOptions,onUpdateValue:setSource}"/>
        <!-- 旧版工具条在空库存也保留检索，不因清空查询卸载输入而丢焦点。 -->
        <NInput :value="view.query" clearable placeholder="搜索已安装项"
          :input-props="{'aria-label':'搜索已安装项'}" @update:value="host.query">
          <template #prefix><component :is="glyph('search',14)"/></template>
        </NInput>
        <NDropdown trigger="click" placement="bottom-end" :options="addOptions" @select="add">
          <NButton size="small" type="primary" :disabled="busy"><component :is="glyph('',13,'M4 12h16M12 4v16')"/> 添加</NButton>
        </NDropdown>
      </div>
    </div>
    <div ref="scroller" class="inst-scroll">
      <div class="wb-installed-intro">
        <p>{{ hints[view.selection] }}</p>
        <NButton v-if="list.length && (view.selection==='all'||view.selection==='plugin')" size="small" quaternary
          @click="slot?.scrollIntoView({block:'start',behavior:'smooth'})">插件管理</NButton>
      </div>
      <slot v-if="view.selection==='microapp'" name="community"/>
      <p v-if="view.loading&&!view.installed" role="status">正在读取已安装内容…</p>
      <div v-if="view.issues&&!view.loading" role="alert" class="wb-installed-alert">
        有 {{ view.issues }} 类内容未能读取，列表可能不完整。
        <NButton size="small" :disabled="busy" @click="host.add('refresh')">重试</NButton>
        <NButton v-if="searchable&&!view.count&&!view.dsh" size="small" @click="clear">清除筛选</NButton>
      </div>
      <section v-if="empty" class="ui-card inst-empty-card">
        <DadaEmpty v-if="view.query" mood="think" :heading="'没有匹配「'+view.query+'」的已安装项'">
          <NButton size="small" @click="clearQuery">清除搜索</NButton>
        </DadaEmpty>
        <DadaEmpty v-else-if="view.source" mood="think" heading="已安装目录没有匹配项。">
          <NButton size="small" @click="clear">清除筛选</NButton>
        </DadaEmpty>
        <DadaEmpty v-else :heading="view.selection==='all'?'还没有安装任何扩展':'还没有安装'+types[view.selection]"
          :body="view.selection==='microapp'?'去「拓展 → 微应用」看看本机与社区，或者让 AI 帮你创建一个':'去市场挑几个，嗒嗒的口袋就更鼓了'">
          <NButton size="small" type="primary" @click="host.market">前往市场</NButton>
        </DadaEmpty>
      </section>
      <div v-if="list.length" class="wb-installed-count">
        <strong>已安装</strong>
        <span role="status">{{ (page-1)*size+1 }}–{{ Math.min(view.count,page*size) }} / {{ view.count }}</span>
        <NButton v-if="searchable" size="small" @click="clear">清除筛选</NButton>
      </div>
      <section v-for="[title,rows] in list" :key="title" class="wb-installed-group">
        <h3>{{ title }}</h3>
        <ul><InstalledRow v-for="row in rows" :key="row.key" :row="row" :label="title" :host="host" :busy="busy"/></ul>
      </section>
      <NPagination v-if="view.count>size" :item-count="view.count" :page-size="size" :page="page" :page-slot="5" @update:page="turn"/>
      <div ref="slot" class="wb-installed-slots"/>
    </div>
  </div>
</template>

<style scoped>
.inst-empty-card {padding:0}
.inst-empty-card :deep(.ui-empty) {min-height:0;padding:24px 16px}
.wb-installed-toolbar {justify-content:space-between}
.wb-installed-alert {display:flex;align-items:center;flex-wrap:wrap;gap:4px 8px}
.wb-installed-toolbar .wb-installed-filter {flex:0 1 390px;flex-wrap:wrap;min-width:0}
.wb-installed-toolbar :deep(.n-button__content) {gap:var(--sp-1)}
.wb-installed-toolbar :deep(.wb-market-choice) {min-width:0}
.wb-installed-group ul {border:1px solid var(--print-rule);border-radius:var(--r-lg);background:var(--bg-panel)}
.wb-installed-group li:last-child {border-bottom:0}
@container installed (max-width:640px){
  .wb-installed-toolbar .wb-installed-filter {flex:1 1 100%}
  .wb-installed-toolbar :deep(.wb-market-choice) {flex:1 1 100%}
}
@container installed (max-width:360px){
  .wb-installed-toolbar :deep(.wb-market-choice) {display:grid;grid-template-columns:repeat(6,minmax(0,1fr))}
  .wb-installed-toolbar :deep(.wb-market-choice button) {grid-column:span 2;white-space:normal;overflow-wrap:anywhere}
  .wb-installed-toolbar :deep(.wb-market-choice button:nth-of-type(n+4)) {grid-column:span 3}
}
</style>
