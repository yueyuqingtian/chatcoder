<script setup lang="ts">
import {computed} from "vue";
import {NInput,NButton,NDropdown,NTooltip,type InputInst} from "naive-ui";
import BrowserTabRail from "./BrowserTabRail.vue";
import BrowserNav from "./BrowserNav.vue";
import BrowserTools from "./BrowserTools.vue";
import "../../panels/browser.css";
import BrowserMoreMenu from "./BrowserMoreMenu.vue";
import {getShellPort} from "../../ports/hostPort";
import DadaMascot from "../../design/DadaMascot.vue";
import SummaryIcon from "./SummaryIcon.vue";
import BrowserFind from "../../native-inspector/BrowserFind.vue";
import BrowserLibrary from "../../native-inspector/BrowserLibrary.vue";
import BrowserDownloads from "../../native-inspector/BrowserDownloads.vue";
import BrowserPick from "./BrowserPick.vue";
import BrowserShot from "../../native-inspector/BrowserShot.vue";
import {toolProps} from "../../native-inspector/link";
import {useBrowserPanel} from "../../native-inspector/browser";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import {isBrowserOpenableUrl,safeVisit} from "../../native-inspector/browserBridge";
const p=defineProps(toolProps);
const {sid,key,actions,state,shelf,field,input,warning,editing,manager,busy,zoom,startQuery,findOpen,downloads,active:a,bookmarked,desk,viewportRef,
  capture,searchable,keys,changeZoom,open,homeTab,mode,save,reset,editId,frequent,frames,frameAttrs,isParked,
  agent,agentTab,elsewhereTab,dialog,dialogInput,revealAgentTab,viewElsewhere,dismissElsewhere,stopAgent,replyDialog,
  newTab,restore,tabStrip,navigationStrip,actionStrip,visited,ctxTab,context,ctxChoices,ctxSelect,host}=useBrowserPanel(p);
const pin=computed(()=>bookmarked.value?"编辑书签":"收藏当前页面");
const hasVault=computed(()=>typeof (window as unknown as {chatcoderAPI?:{browserVaultList?:unknown}}).chatcoderAPI?.browserVaultList==="function");
const shell=getShellPort();
const canExternal=computed(()=>shell.canOpenExternal&&!!p.visible&&p.owner.sessionId===p.scope.sessionId&&p.owner.projectId===p.scope.projectId&&!a.value.loginProtected&&safeVisit(a.value.url));
async function openExternal(){if(!canExternal.value)return;try{await shell.openExternal(a.value.url);}catch{p.scope.notify("系统浏览器未能打开。");}}
function enterAddress(e:KeyboardEvent){if(e.key==="Enter"&&!e.isComposing&&e.keyCode!==229){e.preventDefault();open(input.value);}}
function searchHome(){if(startQuery.value.trim()){open(startQuery.value);startQuery.value="";}}
const collections=computed(()=>[{title:"书签",rows:shelf.value.bookmarks.slice(0,8)},{title:"常访网站",rows:frequent.value}].filter(x=>x.rows.length));
const dialogTitle=computed(()=>!dialog.value?"":dialog.value.type==="confirm"?"网页请求确认":dialog.value.type==="prompt"?"网页请求输入":dialog.value.type==="beforeunload"?"离开此页面？":"网页提示");
// plan-r0108-13：动态提炼当前 AI 微动作标签（点击/输入/滚动/填表等），并在用户主动点入视口时支持即时接管提示。
const cursorActionTag=computed(()=>{
  const lbl=(agent.value.label||"").trim();
  if(!lbl)return "AI";
  if(/输入|键入|填写|type|fill/i.test(lbl))return "AI · 输入";
  if(/点击|单击|双击|click/i.test(lbl))return "AI · 点击";
  if(/滚动|滚轮|scroll/i.test(lbl))return "AI · 滚动";
  if(/导航|打开|前往|navigate/i.test(lbl))return "AI · 导航";
  if(/截图|观察|快照|snapshot/i.test(lbl))return "AI · 观察";
  return "AI";
});
function onViewportTakeover(){
  actions.noteUserActive(sid);
  if(agent.value.phase==="working"&&agent.value.tabId===a.value.id){
    stopAgent();
    p.scope.notify("已暂停 AI 网页操控，控制权已交还给你");
  }
}
</script>
<template>
  <div class="browser-panel bp ni-browser" @keydown="keys" @pointerdown="actions.noteUserActive(sid)">
    <div class="wb-browser-region"><BrowserTabRail :tabs="tabStrip" :has-closed="!!state.closedTabs.length" :create="()=>newTab()" :restore="restore"/></div>
    <div class="bp-toolbar">
      <BrowserNav :v="navigationStrip"/>
      <div class="bp-address"><NInput :ref="el=>field=el as InputInst|null??undefined" v-model:value="input" size="small" class="bp-url ni-location" placeholder="网址或搜索"
        :input-props="{'aria-label':'网址',spellcheck:false,autocomplete:'off'}" @focus="editing=true" @blur="editing=false" @keydown="enterAddress">
        <template #prefix><span class="bp-url-ic"><SummaryIcon :size="13" :fallback="a.owner==='ai'?GLYPHS.highlight:a.url?.startsWith('https://')?GLYPHS.lock:GLYPHS.global"/></span></template>
        <template #suffix>
          <NTooltip v-if="zoom!==100" :delay="350"><template #trigger><NButton size="small" quaternary :aria-label="zoom+'%'" @click="changeZoom(100)">{{zoom}}%</NButton></template>{{zoom}}%</NTooltip>
          <NTooltip :delay="350"><template #trigger><NButton size="small" quaternary :aria-label="pin" :disabled="busy||!!a.loginProtected||!safeVisit(a.url)" @click="bookmarked?mode('books',bookmarked.id):save()"><SummaryIcon :fallback="GLYPHS.star"/></NButton></template>{{pin}}</NTooltip>
        </template>
      </NInput></div>
      <div class="bp-tool-group bp-tools"><BrowserTools :v="actionStrip"/>
        <BrowserMoreMenu :bookmark-bar="shelf.bookmarkBar" :on-books="()=>mode('books')" :on-history="()=>mode('history')" :can-vault="hasVault" :on-vault="()=>mode('vault')" :toggle-bar="()=>shelf.toggleBookmarkBar()"
          :can-find="searchable()" :on-find="()=>findOpen=true" :can-download="desk" :on-downloads="()=>downloads=true"
          :can-zoom="searchable()" :zoom="zoom" :change-zoom="changeZoom" :can-external="canExternal" :open-external="openExternal"/>
      </div><span v-if="a.loading&&visited" class="bp-load is-loading" aria-hidden="true"/>
    </div>
    <BrowserLibrary v-if="manager" :initial="manager" :has-vault="hasVault" :edit-id="editId" :url="a.loginProtected?'':a.url" :title="a.loginProtected?'':a.title||''" @close="manager=undefined;reset()" @visit="open"/>
    <BrowserFind :open="findOpen" :session="key" :tab="a.id" @close="findOpen=false"/>
    <BrowserDownloads :open="downloads" @close="downloads=false"/>
    <BrowserShot v-if="capture.shot.value" :shot="capture.shot.value" :can-attach="!!actionStrip.imageAttachment" :attach="capture.attach" :attach-ref="capture.attachRef" @close="capture.reset"/>
    <p v-if="warning" class="ni-notice" role="alert">{{warning}}</p>
    <div v-if="shelf.bookmarkBar&&shelf.bookmarks.length" class="bp-bookmark-bar" aria-label="书签栏">
      <NTooltip v-for="b in shelf.bookmarks" :key="b.id" :delay="400"><template #trigger><button type="button" class="btn btn-xs btn-ghost" :disabled="!isBrowserOpenableUrl(b.url)" @click="open(b.url)"><SummaryIcon :size="13" :fallback="GLYPHS.global"/><span>{{b.title||host(b.url)}}</span></button></template>{{b.url}}</NTooltip>
    </div>
    <div :ref="el=>{viewportRef=el as HTMLElement|undefined}" class="ni-web-area browser-viewport bp-viewport" :class="{'is-ai-active':agent.phase==='working'&&agent.tabId===a.id}" @pointerdown.capture="onViewportTakeover">
      <BrowserPick v-if="capture.selecting.value" :key="a.id+capture.selecting.value" :multi="capture.selecting.value==='multi'"
        :source="capture.page()" :pick="capture.probe" :attach="capture.attach" :attach-ref="capture.attachRef" @close="capture.reset"/>
      <div v-for="t in frames" :key="t.id" class="browser-tab-frame-wrapper" :class="{'is-parked':isParked(t)}" :inert="isParked(t)" :aria-hidden="isParked(t)">
        <component :is="desk?'webview':'iframe'" v-bind="frameAttrs(t)"/>
        <!-- AI 操作可视化层：光标滑行、描边目标高亮、点击波纹、截图闪白与动态动作标签 -->
        <div v-if="!isParked(t)&&agent.tabId===t.id&&agent.phase!=='idle'" class="bpa-layer" aria-hidden="true">
          <div v-if="agent.highlight&&agent.phase==='working'" :key="agent.highlight.seq" class="bpa-highlight"
            :style="{transform:`translate(${agent.highlight.x}px, ${agent.highlight.y}px)`,width:agent.highlight.width+'px',height:agent.highlight.height+'px'}"/>
          <span v-if="agent.ripple" :key="'r'+agent.ripple.seq" class="bpa-ripple" :style="{left:agent.ripple.x+'px',top:agent.ripple.y+'px'}"/>
          <div v-if="agent.cursor" class="bpa-cursor" :class="{'is-resting':agent.phase!=='working'}"
            :style="{transform:`translate(${agent.cursor.x}px, ${agent.cursor.y}px)`}">
            <svg class="bpa-cursor-glyph" width="18" height="18" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 3l14 8-6 2-3 7z" fill="var(--accent)" stroke="var(--bg-elevated)" stroke-width="1.6" stroke-linejoin="round"/>
            </svg>
            <span class="bpa-cursor-tag">{{cursorActionTag}}</span>
          </div>
          <span v-if="agent.flash>0" :key="'f'+agent.flash" class="bpa-flash"/>
        </div>
      </div>
      <div v-if="!a.url&&!a.src" class="browser-start-page" aria-label="空白标签页"><DadaMascot variant="sketch" mood="calm" :size="44" class="browser-start-dada"/>
        <form class="bp-start-search" @submit.prevent="searchHome"><NInput v-model:value="startQuery" placeholder="输入网址或搜索关键词" :input-props="{'aria-label':'搜索或打开网址'}"><template #prefix><SummaryIcon name="search" :size="15"/></template></NInput>
          <button class="btn btn-secondary btn-sm" type="submit" :disabled="!startQuery.trim()">前往</button></form>
        <section v-for="section in collections" :key="section.title" class="bp-start-section"><h3>{{section.title}}</h3><div class="bp-start-shortcuts">
          <button v-for="row in section.rows" :key="row.url" type="button" class="btn btn-secondary btn-sm bp-start-shortcut" @click="open(row.url)"><SummaryIcon :size="15" fallback="M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0M3 12h18M12 3c5 5 5 13 0 18-5-5-5-13 0-18Z"/><span>{{row.title||row.url}}</span></button>
        </div></section><p class="browser-start-hint">打开网页后，可用工具栏让 AI 分析、诊断或标注页面。</p>
      </div>
      <section v-else-if="a.error||!isBrowserOpenableUrl(a.url||a.src)" class="bp-error" role="alert">
        <div class="bp-error-title">页面无法打开</div>
        <div class="bp-error-msg">{{a.error||"此地址无法在工作区打开。"}}</div>
        <div class="bp-error-actions">
          <button type="button" class="btn btn-sm btn-ghost" @click="homeTab(a.id)">返回起始页</button>
          <button v-if="a.error" type="button" class="btn btn-sm btn-secondary" @click="actions.reload(sid,a.id)">重试</button>
        </div>
      </section>
      <!-- 顶部提示：AI 在另一个标签中操作 -->
      <div v-if="p.visible&&elsewhereTab&&elsewhereTab.id!==a.id" class="bpa-elsewhere" role="status">
        <SummaryIcon :size="13" :fallback="GLYPHS.highlight"/>
        <span class="bpa-elsewhere-text">AI 正在「{{elsewhereTab.title||host(elsewhereTab.url)||'新标签'}}」中操作</span>
        <button type="button" class="btn btn-xs btn-ghost" @click="viewElsewhere">查看</button>
        <button type="button" class="btn btn-xs btn-ghost" @click="dismissElsewhere">忽略</button>
      </div>
      <!-- 底部状态胶囊：AI 正在做什么 / 第几步 / 停止 -->
      <div v-if="p.visible&&agent.phase!=='idle'" class="bpa-capsule" :class="agent.phase==='working'?'is-working':agent.phase==='stopped'?'is-stopped':'is-done'" role="status" aria-live="polite">
        <span class="bpa-capsule-ic"><SummaryIcon :size="14" :fallback="agent.phase==='working'?GLYPHS.highlight:agent.phase==='stopped'?GLYPHS.warning:GLYPHS.check"/></span>
        <span class="bpa-capsule-main" :style="agentTab&&agentTab.id!==a.id?'cursor:pointer':undefined" @click="revealAgentTab">
          <span class="bpa-capsule-who">{{agent.phase==='working'?'AI 正在操作':agent.phase==='stopped'?'AI 已停止':'AI 已完成操作'}}</span>
          <span class="bpa-capsule-label">{{agent.phase==='working'?(agent.label||'执行中…'):(agent.label||(agent.steps?'共 '+agent.steps+' 步':'已读取页面'))}}</span>
        </span>
        <span v-if="agent.phase==='working'&&agent.steps>0" class="bpa-capsule-step">第 {{agent.steps}} 步</span>
        <button v-if="agent.phase==='working'" type="button" class="btn btn-xs btn-ghost bpa-capsule-stop" @click="stopAgent">
          <SummaryIcon :size="12" :fallback="GLYPHS.border"/>停止
        </button>
      </div>
      <!-- 网页弹窗：应用内对话框 -->
      <Transition name="bpa-modal">
      <div v-if="dialog" class="bpa-dialog-scrim">
        <div class="bpa-dialog" role="alertdialog" :aria-label="dialogTitle">
          <div class="bpa-dialog-head">
            <span class="bpa-dialog-title">{{dialogTitle}}</span>
            <span class="bpa-dialog-badge">网页交互</span>
          </div>
          <div class="bpa-dialog-msg">{{dialog.message||(dialog.type==='beforeunload'?'页面上的修改可能不会保存。':'')}}</div>
          <NInput v-if="dialog.type==='prompt'" v-model:value="dialogInput" size="small" class="bpa-dialog-input"
            @keydown.enter="replyDialog(true)" @keydown.escape="replyDialog(false)"/>
          <div class="bpa-dialog-actions">
            <button v-if="dialog.type!=='alert'" type="button" class="btn btn-sm btn-secondary" @click="replyDialog(false)">取消</button>
            <button type="button" class="btn btn-sm btn-primary" @click="replyDialog(true)">{{dialog.type==='beforeunload'?'离开页面':'确定'}}</button>
          </div>
        </div>
      </div>
      </Transition>
    </div>
    <NDropdown v-if="context&&ctxTab" trigger="manual" show :x="context.x" :y="context.y" placement="bottom-start" :options="ctxChoices" @clickoutside="context=undefined" @select="ctxSelect"/>
  </div>
</template>
<style scoped>
.bpa-capsule.is-stopped { min-width:0; padding-inline-end:14px; line-height:1.5; }
.bpa-capsule.is-stopped .bpa-capsule-ic { color:var(--warning); }
</style>
