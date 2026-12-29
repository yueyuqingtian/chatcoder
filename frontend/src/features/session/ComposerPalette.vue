<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import {fitHomePalette} from "./fitHomePalette";
import { NButton } from "naive-ui";
import type { useComposerPalette } from "./useComposerPalette";
function section(k:string){return ["capability","mcp","plugin","microapp","skill"].includes(k)?k:"command";}
function heading(k:string,en:boolean){return ({command:en?"Commands":"快捷命令",capability:en?"Built-in capabilities":"内置能力",microapp:en?"Micro apps":"微应用",skill:en?"Skills ($)":"技能（$）",mcp:en?"Connectors":"连接器",plugin:en?"Plugins":"插件"})[section(k)];}
const props=defineProps<{model:ReturnType<typeof useComposerPalette>}>();
const layer=ref<HTMLElement|null>(null);
watch(layer,(el,_prior,dispose)=>{if(el)dispose(fitHomePalette(el));},{flush:"post"});
const list=ref<HTMLElement|null>(null), cancelKey=ref<HTMLElement|null>(null);
watch(()=>props.model.index.value,()=>void nextTick(()=>list.value?.querySelector('[aria-selected="true"]')?.scrollIntoView({block:"nearest"})));
watch(()=>!!props.model.confirm.value,on=>{if(on)void nextTick(()=>cancelKey.value?.focus({preventScroll:true}));});
</script>
<template>
  <section v-if="model.visible.value" ref="layer" data-composer-palette class="composer-shortcuts" role="dialog"
    :aria-label="model.kind.value==='skill' ? (model.en.value?'Skills':'技能') : (model.en.value?'Commands and extensions':'命令与拓展')"
    @mousedown.prevent @keydown.esc.stop.prevent="model.cancel">
    <template v-if="model.confirm.value">
      <strong>{{model.en.value?'Switch execution mode?':'切换执行模式？'}}</strong>
      <p class="shortcut-note">{{model.en.value?'The current approval setting stays unchanged.':'将离开受限模式，当前审批设置保持不变。'}}</p>
      <div class="shortcut-actions"><button ref="cancelKey" @click="model.cancel">{{model.en.value?'Cancel':'取消'}}</button>
        <NButton size="small" @click="model.approve">{{model.en.value?'Switch mode':'确认切换'}}</NButton></div>
    </template>
    <template v-else>
      <header class="shortcut-title"><strong>{{model.kind.value==='skill'?(model.en.value?'Skills':'技能'):(model.en.value?'Commands and extensions':'命令与拓展')}}</strong>
        <span>{{model.en.value?'Type to search':'输入名称，快速查找'}}</span></header>
      <div ref="list" class="shortcut-list"><div :id="model.id" role="listbox" :aria-label="model.en.value?'Command options':'命令候选'">
        <template v-for="(item,i) in model.choices.value" :key="item.kind+':'+('id' in item?item.id:item.label)">
          <div v-if="!i || section(item.kind)!==section(model.choices.value[i-1].kind)" class="shortcut-group">
            {{heading(item.kind,model.en.value)}}</div>
          <div :id="model.id+'-'+i" role="option" :aria-selected="model.index.value===i" @mouseenter="model.index.value=i"><NButton quaternary size="small" :tabindex="-1" class="shortcut-line" @click="model.pick(item)">
            <span aria-hidden="true" class="shortcut-glyph">{{item.kind==='microapp'?'@':item.kind==='skill'?'$':item.kind==='mcp'?'⌁':item.kind==='plugin'?'◇':item.kind==='capability'?'⌘':'/'}}</span>
            <strong>{{item.label}}</strong><span class="shortcut-desc">{{model.en.value?item.en:item.zh}}</span>
          </NButton></div>
        </template>
        <p v-if="!model.choices.value.length" class="shortcut-note" role="status">{{model.en.value?'No matches':'未找到匹配的命令或拓展'}}</p>
        </div>
      <section v-if="model.microEmpty.value" class="shortcut-micro" :aria-label="model.en.value?'Micro apps':'微应用'">
        <strong>{{model.en.value?'Micro apps':'微应用'}}</strong>
        <div><span>{{model.en.value?'No micro apps installed':'还没有微应用'}}</span>
        <NButton size="tiny" quaternary @click="model.microAction('create')">{{model.en.value?'Ask AI to create':'让 AI 创建'}}</NButton>
        <NButton size="tiny" quaternary @click="model.microAction('install')">{{model.en.value?'Browse extensions':'去拓展里安装'}}</NButton></div>
      </section>
      <p v-else-if="model.kind.value==='slash'&&model.microStatus.value==='unavailable'" role="status" class="shortcut-note">{{model.en.value?'Micro app inventory unavailable':'无法读取已安装微应用'}}</p>
      <p v-if="model.kind.value==='slash'&&model.extDisabled.value" class="shortcut-note">{{model.en.value?model.extDisabled.value+' connector(s) disabled':'另有 '+model.extDisabled.value+' 个连接器未启用'}} <NButton size="tiny" quaternary @click="model.manageExtensions">{{model.en.value?'Manage extensions':'管理拓展'}}</NButton></p>
      <p v-if="model.kind.value==='slash'&&model.extFailed.value.length" class="shortcut-note" role="status">{{model.en.value?'Unavailable: ':'暂时无法读取：'}}{{model.extFailed.value.map(k=>heading(k,model.en.value)).join('、')}}</p>
      </div>
      <footer>{{model.en.value?'↑↓ Navigate':'↑↓ 选择'}}<span>{{model.en.value?'Enter / Tab to choose':'Enter / Tab 选择'}}</span><span>{{model.en.value?'Esc to close':'Esc 关闭'}}</span></footer>
    </template>
  </section>
</template>
<style scoped>
.composer-shortcuts{position:absolute;z-index:var(--z-pop,15);inset-inline:0;inset-block-end:calc(100% + 8px + var(--shortcut-anchor-rise,0px));box-sizing:border-box;width:auto;max-height:min(420px,var(--shortcut-room,54vh));display:flex;flex-direction:column;overflow:hidden;
padding:6px;border:1px solid var(--border);border-radius:var(--r-pop);background:var(--bg-panel);color:var(--text-1);box-shadow:var(--shadow-pop)}
.shortcut-title{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:6px 8px 8px;font-size:13px}.shortcut-title span,.shortcut-desc,.shortcut-note{color:var(--text-3)}
.shortcut-title span,.shortcut-group{font-size:11px}.shortcut-list{min-height:0;overflow-y:auto;overscroll-behavior:contain;scrollbar-gutter:stable;margin-top:8px}
.shortcut-group{position:sticky;top:0;z-index:1;padding:4px 8px;background:var(--bg-panel);color:var(--text-3);font-weight:600}
.shortcut-line{display:flex;width:100%;min-height:34px;height:auto;justify-content:flex-start;border-radius:var(--r-md);padding:6px 8px;text-align:left}
.shortcut-line :deep(.n-button__content){width:100%;display:grid;grid-template-columns:20px minmax(58px,100px) minmax(0,1fr);align-items:baseline;gap:8px;line-height:1.3}
[aria-selected=true] .shortcut-line{background:var(--bg-hover)}.shortcut-glyph{justify-self:center;color:var(--text-3)}.shortcut-desc{overflow:hidden;white-space:nowrap;text-overflow:ellipsis;font-size:12px}
footer{display:flex;flex-wrap:wrap;gap:2px 10px;padding:6px 8px 2px;margin-top:4px;border-top:1px solid var(--border);color:var(--text-3);font-size:10px;line-height:1.35}
.shortcut-actions{display:flex;justify-content:flex-end;gap:8px}.shortcut-actions button{color:inherit}.shortcut-note{padding:4px 8px;font-size:12px}
.shortcut-micro{padding:5px 8px;font-size:12px}.shortcut-micro>div{display:flex;gap:6px;align-items:center;flex-wrap:wrap}.shortcut-micro span{color:var(--text-3)}
</style>
