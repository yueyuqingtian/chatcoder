<script setup lang="ts">
import DadaEmpty from "../../design/DadaEmpty.vue";
import { createLayoutBatcher, motion } from "../../core-plugins/motion";
import { computed,onBeforeUnmount,onMounted,useTemplateRef,watch } from "vue";
import { NButton,NInput } from "naive-ui";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import { stoppedText } from "../../core/stoppedReply";
import { useTranscriptFind } from "../../native-stream/find";
import { useReading } from "../../native-stream/scroll";
import { retrySource } from "../../native-stream/records";
import { TranscriptOutline } from "../../native-stream/outline";
import { PendingDecision } from "../../native-stream/decisions";
import { LiveTail,Regenerate,TranscriptRow } from "../../native-stream/rows";
import NativeSuggestionCard from "../../native-stream/NativeSuggestionCard.vue";
import NativeErrorCard from "../../native-stream/NativeErrorCard.vue";
import { Markup } from "../../native-stream/markup";
import type { NativeTranscriptModel } from "../../native-stream/types";
import "../../native-stream/transcript.css";

import {provideWorkflowCardPort} from "../../native-stream/workflowCardPort";
import {provideTurnRoster} from "../../native-stream/turnRoster";
import SessionTools from "../../center/SessionTools.vue";
import type {NativeScope} from "../../native/scope";
const props=defineProps<{model:NativeTranscriptModel;scope?:NativeScope}>();
import {provideProjectReadIntent} from "../../native-stream/projectReadIntent";
import {provideActiveReadOwner} from "../../native-stream/liveReadOwner";
provideActiveReadOwner(()=>props.model);
provideTurnRoster();
provideWorkflowCardPort(()=>props.scope,()=>props.model);
provideProjectReadIntent(()=>props.scope,()=>props.model);
const batcher=createLayoutBatcher({isFrozen:()=>motion.isActive()});
const read=useReading(()=>props.model,batcher);
const {view,following,overflowing,unread,bookmarkAvailable,bookmarkBusy,bookmarkFailed,bookmarkFloor,resumeBookmark}=read;
const find=useTranscriptFind(()=>props.model,read);
const {showing,query,change,enter,pending,locating,ordinal,matches,before,step,close,failed,missing,search,hit}=find;
watch(showing,open=>{if(open)read.interruptRecall();},{flush:"sync"});
function preempt(event:MouseEvent|KeyboardEvent){
  if(event.isTrusted&&(!(event instanceof KeyboardEvent)||event.key==="Enter"||event.key===" "))read.interruptRecall();
}
const en=computed(()=>!!props.model.en);
const content=useTemplateRef<HTMLElement>("content");
const errorSource=computed(()=>retrySource(props.model.errorTurnId?
  read.rows.value.find(row=>row.turn?.id===props.model.errorTurnId):undefined,props.model));
// plan-retry-ui-23：当该失败轮次已在消息流中落库渲染内联 error 卡片时，不再在尾部重复渲染第二张报错卡。
const hasInlineTurnError=computed(()=>{
  const tid=props.model.errorTurnId;
  if(!tid||!props.model.error)return false;
  const row=read.rows.value.find(r=>r.turn?.id===tid);
  return !!row?.items.some(m=>m.msg_type==="error"&&m.session_id===props.model.sessionId);
});
const preview=computed(()=>stoppedText(props.model.preview??null,props.model.messages,props.model.sessionId,props.model.preview?.turn??null));
const request=computed(()=>props.model.approvals?.[0]);
const findLabel=computed(()=>en.value?"Find in conversation":"搜索会话");
const findInputTheme={color:"transparent",colorFocus:"transparent",textColor:"var(--text-1)",caretColor:"var(--text-1)"};
const hint=computed(()=>failed.value?(en.value?"Only loaded messages":"仅已加载消息"):
  missing.value?(en.value?"No longer available":"无法定位此条消息"):"");
const count=computed(()=>ordinal.value<0?"0":(ordinal.value+1)+"/"+matches.value.length+(before.value?"+":""));
const contentResizeKey=Symbol("transcript-content-resize");
const contentWriteKey=Symbol("transcript-content-write");
let stopContentResize:(()=>void)|undefined;
let stopMotion:(()=>void)|undefined;
let frame=0;
function activeRow(row:typeof view.value.rows[number]){
  return props.model.running&&(!props.model.runId||row.turn?.id===props.model.runId);
}
function fromTitle(){
  read.interruptRecall();
  const id=props.model.sessionId;
  const button=document.querySelector<HTMLElement>(".titlebar-more-btn");
  cancelAnimationFrame(frame);
  frame=requestAnimationFrame(()=>{
    if(read.flow.value?.isConnected&&id===props.model.sessionId)find.open(button);
  });
}
function page(earlier:boolean,event?:MouseEvent){
  read.browseReading();
  props.model.onBrowse?.(event?.isTrusted??false);
  read.release();
  if(earlier)props.model.onEarlier();else props.model.onLater?.();
}
function shortcut(event:KeyboardEvent){if(props.model.embedded)find.shortcut(event);}
onMounted(()=>{
  stopMotion=motion.subscribe(active=>{if(!active)batcher.flushPending();});
  if(content.value){
    // 读阶段只登记写阶段吸底修正，避免 ResizeObserver 回调直接改 scrollTop 引起回环。
    stopContentResize=batcher.observeResize(content.value,()=>{
      batcher.write(contentWriteKey,()=>read.flushPin());
    },contentResizeKey);
  }
  if(!props.model.embedded){
    document.addEventListener("keydown",find.shortcut);
    window.addEventListener("chatcoder:find-messages",fromTitle);
  }
});
let hideScroll=0;
function showScroll(){
  const flow=read.flow.value;
  if(!flow)return;
  flow.classList.add("is-scrolling");
  clearTimeout(hideScroll);
  hideScroll=window.setTimeout(()=>flow.classList.remove("is-scrolling"),850);
}
function hoverScroll(e:PointerEvent){
  const flow=read.flow.value;
  if(flow)flow.classList.toggle("at-scroll-edge",e.clientX>=flow.getBoundingClientRect().right-16);
}
onBeforeUnmount(()=>{
  clearTimeout(hideScroll);
  stopContentResize?.();stopContentResize=undefined;
  stopMotion?.();stopMotion=undefined;
  batcher.dispose();cancelAnimationFrame(frame);
  document.removeEventListener("keydown",find.shortcut);
  window.removeEventListener("chatcoder:find-messages",fromTitle);
});
defineExpose({jumpTo:read.jumpTo,toBottom:read.bottom,search:find.open});
</script>

<template>
  <div class="ntr" data-native-transcript="vue" :data-native-embedded="model.embedded||undefined"
    @keydown="shortcut" @keydown.capture="preempt" @pointerdown.capture="preempt" @click.capture="preempt">
    <div v-if="showing" class="ntr-search-wrap" role="search" :aria-label="findLabel">
      <div class="ntr-search">
        <NInput ref="queryInput" size="small" clearable :bordered="false" :value="query"
          :theme-overrides="findInputTheme" :input-props="{'aria-label':findLabel}"
          :placeholder="findLabel" @update:value="change" @keydown="enter">
          <template #prefix><Glyph :path="GLYPHS.search" :size="14"/></template>
        </NInput>
        <span class="ntr-hint" role="status">{{pending||locating?'…':count}}</span>
        <NButton size="tiny" quaternary class="ntr-search-btn" :aria-label="en?'Previous':'上一项'" :disabled="!matches.length" @click="step(-1)">
          <Glyph :path="GLYPHS.up" :size="14"/>
        </NButton>
        <NButton size="tiny" quaternary class="ntr-search-btn ntr-search-down" :aria-label="en?'Next':'下一项'" :disabled="!matches.length" @click="step(1)">
          <Glyph :path="GLYPHS.up" :size="14"/>
        </NButton>
        <NButton size="tiny" quaternary class="ntr-search-btn" :aria-label="en?'Close':'关闭'" @click="close()">
          <Glyph :path="GLYPHS.close" :size="14"/>
        </NButton>
      </div>
      <div v-if="hint||before" class="ntr-search-note">
        <span v-if="hint" role="status">{{hint}}</span>
        <NButton v-if="failed" size="small" quaternary @click="search(!!before)">{{en?'Retry search':'重试搜索'}}</NButton>
        <NButton v-else-if="before" size="small" quaternary :disabled="pending" @click="search(true)">{{en?'Earlier matches':'更早的结果'}}</NButton>
      </div>
    </div>
    <SessionTools v-if="scope&&!model.embedded&&model.sessionId&&model.sessionId===scope.sessionId" :key="'tools:'+scope.projectId+':'+model.sessionId"
      :scope="scope" :sid="model.sessionId" :running="model.running" :run-id="model.runId"/>
    <TranscriptOutline v-if="!model.embedded&&model.sessionId" :key="model.sessionId" :model="model" :read="read"/>
    <div v-if="!showing&&(bookmarkAvailable||bookmarkBusy||bookmarkFailed)" class="ntr-search-note">
      <NButton v-if="bookmarkAvailable||bookmarkBusy" data-resume-bookmark size="small" quaternary
        :disabled="bookmarkBusy" :loading="bookmarkBusy" @click="resumeBookmark">
        {{en?'Return to last reading position':'回到上次阅读位置'}}
      </NButton>
      <span v-if="bookmarkFailed" role="status">
        {{en?'Could not verify that message and its turn. The current view was kept.':'无法核对原消息及所属轮次，仍保留当前视图。'}}
      </span>
    </div>
    <div v-if="model.syncError" class="ntr-sync-alert" role="alert" data-sync-state="unsynced">
      <span class="ntr-sync-text">{{model.syncError}}</span>
      <NButton size="small" :loading="!!model.syncPending" :disabled="!!model.syncPending"
        @click="model.onAction('resync',{sessionId:model.sessionId})">{{en?'Retry sync':'重新同步'}}</NButton>
    </div>
    <div ref="flow" class="message-flow ntr-flow" @scroll.passive="showScroll" @pointermove.passive="hoverScroll"
      @pointerleave="read.flow.value?.classList.remove('at-scroll-edge')" tabindex="0" role="region"
      :aria-label="en?'Conversation':'对话记录'" :aria-busy="model.loading" v-bind="read.events">
      <div ref="content" class="ntr-page" :style="bookmarkFloor!==undefined?{minHeight:bookmarkFloor+'px'}:undefined">
        <DadaEmpty v-if="!model.loading && !model.running && !read.rows.value.length && !model.more && !model.embedded" size="lg"
          :heading="en?'Start a conversation':'开始对话'" :body="en?'Type your first task below.':'在下方输入第一条任务，或输入 @ 引用项目文件。'"/>
        <div v-if="model.more" class="ntr-history">
          <NButton size="small" quaternary :loading="!!model.loadingEarlier" :disabled="model.loading||model.loadingEarlier||model.loadingLater"
            @click="page(true,$event)">{{en?'Load earlier messages':'查看更早的消息'}}</NButton>
        </div>
        <div v-if="model.loading&&!read.rows.value.length" class="ntr-hint" role="status">{{en?'Loading conversation…':'正在读取对话…'}}</div>
        <div aria-hidden="true" :style="{height:view.above+'px'}"/>
        <div v-for="(row,n) in view.rows" :key="model.sessionId+':'+row.key" :ref="el=>read.observeRow(row.key,el)"
          class="message-flow-virtual-item ntr-window-row" :data-row-key="row.key" :data-index="n+view.first"
          :data-row-kind="row.turn?'turn':'message'" :data-row-live="activeRow(row)||undefined">
          <TranscriptRow :row="row" :model="model" :hit="hit&&row.items.some(item=>item.id===hit)?hit:undefined"/>
        </div>
        <div aria-hidden="true" :style="{height:view.below+'px'}"/>
        <div v-if="view.tail&&model.newer&&model.onLater" class="ntr-history ntr-later">
          <NButton size="small" quaternary :loading="!!model.loadingLater" :disabled="model.loading||model.loadingEarlier||model.loadingLater"
            @click="page(false,$event)">{{en?'Load later messages':'查看后续消息'}}</NButton>
        </div>
        <template v-if="view.tail&&!model.newer">
          <div v-if="preview" class="ntr-preview"><Markup :source="preview" :model="model"/></div>
          <LiveTail v-if="model.running" :key="model.sessionId??'new'" :model="model"/>
          <NativeSuggestionCard v-else-if="!model.loading&&!model.embedded&&model.suggestion&&model.suggestion.session_id===model.sessionId" :model="model"/>
          <NativeErrorCard v-if="!model.loading&&model.error && !hasInlineTurnError" variant="trailing" :text="model.error" :en="en"
            :can-dismiss="true" @dismiss="model.onAction('dismiss-error',{sessionId:model.sessionId})">
            <template v-if="model.errorTurnId" #retry>
              <Regenerate :model="model" :source="errorSource" failure/>
            </template>
          </NativeErrorCard>
        </template>
      </div>
    </div>
    <PendingDecision v-if="(!scope||model.embedded)&&request&&request.sessionId===model.sessionId" :key="request.sessionId+':'+request.id" :model="model" :request="request"/>
    <NButton v-if="model.newer||(!following&&overflowing)" class="flow-scroll-bottom-btn ntr-back" circle size="small"
      :data-has-update="unread||undefined" :aria-label="unread?(en?'New reply. Return to bottom':'有新回复，回到底部'):(en?'Return to bottom':'回到底部')"
      @click="read.bottom()">↓</NButton>
  </div>
</template>
