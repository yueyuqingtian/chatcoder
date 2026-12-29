<script setup lang="ts">
import DadaMascot from "../design/DadaMascot.vue";
import { computed,type VNode } from "vue";
import { NButton } from "naive-ui";
import { glyph } from "../design/glyph";
import { walkChoices } from "../design-support/scopeRail";
import type { Palette,Result,Tab } from "./Palette";
import MatchedText from "./MatchedText.vue";
import "./palette.css";
import "../design-support/command-ledger.css";

const {v}=defineProps<{v:Palette}>();
const icons:Record<Result["icon"],()=>VNode> = {
  chat: () => glyph("chat",14),
  new: () => glyph("new",14,"M4 12h16M12 4v16"),
  project: () => glyph("project",14),
  settings: () => glyph("general",14),
  sidebar: () => glyph("sidebar",14,"M4 4h16v16H4ZM10 4v16"),
  terminal: () => glyph("draft",14),
  slash: () => glyph("slash",14,"M14 2 4 14h7l-1 8 10-12h-7Z"),
  file: () => glyph("rules",14),
  all: () => glyph("skills",14),
};
const search=()=>glyph("search",15);
const erase=()=>glyph("close",14,"M6 6L18 18M18 6L6 18");
const filters:Tab[]=["all","action","task","file"];
const picture={all:icons.all,action:icons.slash,task:icons.chat,file:icons.file};
const activeId=computed(()=>v.count?v.listId+"-option-"+v.selected:undefined);
const word=computed(()=>v.query.trim());
// 任务最多 60 条、其余最多 24 个操作和 60 个文件。常驻选项让读屏始终能解析当前项。
const sections=computed(()=>{
  let position=0;
  return v.groups.map(group=>{
    const start=position;
    position+=group.items.length;
    return {...group,start};
  });
});
function bind(el:unknown){v.bind(el instanceof HTMLInputElement?el:null);}
function bindList(el:unknown){v.bindList(el instanceof HTMLDivElement?el:null);}
function keepInput(e:MouseEvent){
  if(e.target instanceof Element&&e.target.closest(".cmd-erase"))e.preventDefault();
}
function clear(e:MouseEvent){
  const row=(e.currentTarget as HTMLElement).parentElement;
  row?.querySelector<HTMLInputElement>(".cmd-center-input")?.focus({preventScroll:true});
  v.change("");
}
/** 按当前视窗翻页；保留输入和组合框焦点，不模拟选中或打开动作。 */
function pageThrough(v: Palette, e: KeyboardEvent) {
  if (e.key !== "PageDown" && e.key !== "PageUp") return v.key(e);
  if (e.isComposing || e.keyCode === 229 || e.ctrlKey || e.altKey || e.shiftKey || e.metaKey || !v.count) return;
  const list = document.getElementById(v.listId);
  const current = list?.querySelector<HTMLElement>('[role=option][aria-selected=true]');
  if (!list || !current) return;
  const height = current.getBoundingClientRect().height;
  if (!height || !list.clientHeight) return;
  const step = Math.max(1,Math.floor(list.clientHeight/height));
  const next = Math.max(0,Math.min(v.count-1,v.selected+(e.key==="PageDown" ? step : -step)));
  e.preventDefault();
  e.stopPropagation();
  if (next !== v.selected) v.hover(next);
}

</script>

<template>
  <div class="cmd-center-input-wrap" @mousedown.capture="keepInput">
    <component :is="search"/>
    <!-- 原生组合框保留 IME 和 aria-activedescendant；不创建第二套弹层。 -->
    <input :ref="bind" class="cmd-center-input" role="combobox"
      :placeholder="v.placeholder" :value="v.query" :aria-label="v.placeholder" aria-autocomplete="list"
      :aria-controls="v.listId" aria-expanded="true" :aria-activedescendant="activeId"
      :aria-keyshortcuts="v.count>1?'PageUp PageDown':undefined"
      @input="v.change(($event.target as HTMLInputElement).value)" @keydown="pageThrough(v,$event)"/>
    <span v-if="v.count>0" class="cmd-position" aria-hidden="true">{{ v.selected+1 }} / {{ v.count }}</span>
    <NButton v-if="v.query" size="small" quaternary class="cmd-erase" :aria-label="v.en?'Clear search':'清空搜索'"
      @click="clear"><component :is="erase"/></NButton>
  </div>
  <div class="cmd-center-tabs" role="group" :aria-label="v.en?'Filter results':'筛选结果'" @keydown="walkChoices">
    <NButton v-for="key in filters" :key="key" size="small" quaternary class="cmd-center-tab"
      :aria-pressed="v.tab===key" @click="v.switchTo(key)"><component :is="picture[key]"/>{{ v.tabs[key] }}</NButton>
  </div>
  <div :id="v.listId" :ref="bindList"
    class="cmd-center-list" role="listbox" :aria-busy="v.busy" :aria-label="v.en?'Results':'搜索结果'">
    <div v-if="!v.count" class="cmd-center-empty" :role="v.busy?'status':v.failed?'alert':undefined"><DadaMascot :size="36"/>{{ v.empty }}</div>
    <template v-else>
      <div v-for="group in sections" :key="group.title" class="cmd-center-group" role="group" :aria-label="group.title">
        <div class="cmd-center-group-title">{{ group.title }}</div>
        <div v-for="(row,i) in group.items" :id="v.listId+'-option-'+(group.start+i)" :key="group.start+i"
          class="cmd-center-item" :class="{active:group.start+i===v.selected}" role="option"
          :aria-selected="group.start+i===v.selected" :aria-posinset="group.start+i+1" :aria-setsize="v.count"
          @mousemove="group.start+i!==v.selected&&v.hover(group.start+i)" @mousedown.prevent @click="v.choose(group.start+i,$event)">
          <span class="cmd-center-item-icon"><component :is="icons[row.icon]"/></span>
          <span class="cmd-center-item-label" :class="{'is-file':row.icon==='file'}">
            <template v-if="row.icon==='file'">
              <span class="cmd-center-file-name"><MatchedText :label="row.label" :word="word"/></span>
              <span v-if="row.dir" class="cmd-center-file-dir"><MatchedText :label="row.dir" :word="word"/></span>
            </template>
            <MatchedText v-else :label="row.label" :word="word"/>
          </span>
          <span v-if="row.hint" class="cmd-center-item-hint">{{ row.hint }}</span>
        </div>
      </div>
    </template>
  </div>
  <div class="cmd-center-footer" aria-hidden="true">
    <span><kbd>↑ ↓</kbd>{{ v.en?"Navigate":"选择" }}</span>
    <span v-if="v.count>10" class="cmd-paging"><kbd>PgUp PgDn</kbd>{{ v.en?"Page":"翻页" }}</span>
    <span><kbd>Enter</kbd>{{ v.en?"Open":"打开" }}</span>
    <span><kbd>Esc</kbd>{{ v.en?"Close":"关闭" }}</span>
  </div>
</template>
