<script setup lang="ts">
import {computed} from "vue";
import ComposerAttach from "../session/ComposerAttach.vue";
import ComposerSend from "../session/ComposerSend.vue";
import VoiceInputControl from "../session/VoiceInputControl.vue";
import {useInlineVoiceDraft} from "../session/useInlineVoiceDraft";
import "../session/composer-parity.css";
import NativeReferences from "../session/NativeReferences.vue";
import {referenceLabel} from "../../native/references";
import ComposerInput from "../session/ComposerInput.vue";
import {NButton,NModal} from "naive-ui";
import {toolProps} from "../../native-inspector/link";
import {useSideSession} from "../../native-inspector/side";
import SideHeader from "./SideHeader.vue";
import SidePicker from "./SideQuotePicker.vue";
import "../../panels/side.css";
import {NativeUndo} from "../../native/composer";
import {NativeTranscript} from "../../native-stream";
import TurnOptions from "../session/TurnOptions.vue";
import DadaMascot from "../../design/DadaMascot.vue";
import Glyph from "../../design/atoms/Glyph.vue";
const props=defineProps(toolProps);const {scope,c,undo,model,drafts:q,blocked,sending,permitted,active,loading,creating,removing,failed,target,note,input,transcript,
  attachCap,attachAvailable,pickSideFiles,send,remove,ops,data,editText,onPaste,submitKey}=useSideSession(props,props.owner.sessionId!);
const d=c.draft;
const {voicePreview,voiceStatus,voiceAnchor,trackCaret,onVoicePreview,commitVoice,applyVoiceRefine}=useInlineVoiceDraft({
  getText:()=>d.value.text,
  setText:next=>editText(next),
  getElement:()=>input.value?.textareaElRef,
});
const attachText=computed(()=>attachCap.value==="unknown"?"正在等待或未取得工作区能力握手":!attachAvailable.value?(scope.profile?.release?"当前工作区未启用附件":"当前独立工作区未启用附件"):scope.profile?.imageUploads?"添加图片或文本附件":scope.profile?.isolated?"添加本地文本附件（.txt/.md/.csv/.tsv）":"添加侧边附件");
</script>
<template>
  <section class="sd-panel wb-side ni-side" @keydown.capture="e=>{if(!e.isComposing&&e.keyCode!==229)q.trap(e)}">
    <SideHeader :data="data" :ops="ops"/>
    <div v-if="note" role="alert" class="ni-notice">{{note}}</div>
    <div v-if="active&&!failed" :key="'side:'+active.id" class="sd-convo">
      <Transition name="sd-float"><div v-if="q.open.value" class="ni-side-mask" @click.self="q.close()"><SidePicker :data="data" :ops="ops">
        <NButton v-if="q.before.value||q.reading.value||q.failure.value" class="ni-side-more" size="small" :loading="q.reading.value" @click="q.read(!!q.before.value)">
          {{q.failure.value?"读取失败，重试":q.reading.value?"读取主对话…":"更早的轮次"}}</NButton>
      </SidePicker></div></Transition>
      <div class="sd-body"><NativeTranscript :key="active.id" :ref="el=>transcript=el as {search():void}|null??undefined" :model="model"/></div>
      <div v-if="q.selection.value" class="sd-context"><Glyph name="chat" :size="13"/><span class="sd-context-text">已引用主对话 {{q.selection.value.count}} 轮上下文<span class="sd-context-sub"> · 约 {{q.selection.value.body.length.toLocaleString('zh-CN')}} 字 · 随下一条提问发送一次</span></span>
        <NButton size="tiny" quaternary aria-label="取消引用" @click="q.set()"><Glyph :size="14" path="M5 5l14 14M5 19 19 5"/></NButton></div>
      <div v-show="!model.approvals?.length" class="sd-composer writing-surface"><div class="native-composer composer-main">
        <NativeReferences :scope="scope" :conversation="c" :field="input?.textareaElRef" :write="editText" :disabled="!permitted()||q.open.value"/>
        <div class="input-stack">
        <div v-if="d.refs.length" class="ni-side-files">
          <NButton v-for="(item,i) in d.refs" :key="item.kind+item.value" size="tiny" @click="c.setDraft({refs:d.refs.filter((_,n)=>n!==i)})">{{referenceLabel(item)}} ×</NButton>
        </div>
        <div v-if="d.attachments.length" class="ni-side-files"><NButton v-for="(f,i) in d.attachments" :key="i" size="tiny" :disabled="blocked" @click="c.setDraft({attachments:d.attachments.filter((_,n)=>n!==i)})">{{String(f.filename??f.name??"附件")}} ×</NButton></div>
        <small v-if="d.attachments.length&&(scope.profile?.isolated||attachCap==='unknown')" class="native-ref-note">{{attachCap==="unknown"?"当前工作区附件能力尚未确认，请先移除附件再发送。":attachAvailable?"发送时，这些附件会一并提供给所选模型。":(scope.profile?.release?"当前工作区未启用附件，请移除后再发送。":"当前独立工作区未启用附件，请移除后再发送。")}}</small>
        <ComposerInput :ref="el=>input=el as InstanceType<typeof ComposerInput>|null??undefined" compact :placeholder="c.state.running?'正在回复…':'输入消息，Shift + Enter 换行'"
          :value="d.text" :voice-preview="voicePreview" :voice-status="voiceStatus" :voice-anchor="voiceAnchor"
          :input-props="{'aria-label':'侧边消息',onPaste}" @update:value="editText" @keydown="submitKey" @caret="trackCaret"/>
        </div>
        <div class="composer-toolbar cc-toolbar native-compose-tools">
          <ComposerAttach :label="attachText" :hint="attachText" :busy="c.uploading.value" :disabled="blocked||!attachAvailable" @activate="pickSideFiles"/>
          <TurnOptions :model="c.options" :disabled="blocked||!permitted()||c.decisionPending.value||c.model.value.loading" with-model/>
          <span class="cc-toolbar-spacer" aria-hidden="true"/>
          <VoiceInputControl compact :disabled="blocked||sending" :session-id="active.id" @preview="onVoicePreview" @transcript="commitVoice" @refined="applyVoiceRefine" @error="scope.notify"/>
          <ComposerSend :mode="c.state.running?'stop':'send'" :label="c.state.running?'停止':'发送（Enter）'"
            :busy="c.state.running?c.stopping.value:c.busy.value"
            :disabled="c.state.running?!c.state.runId||!permitted():sending||!d.text.trim()&&!d.attachments.length"
            @activate="c.state.running?c.stop():send()"/>
        </div>
      </div></div>
    </div>
    <div v-else key="empty" class="wb-side-blank"><div class="sd-empty wb-side-empty"><DadaMascot :size="56" variant="sketch"/>
      <strong>{{loading?"正在读取侧边会话…":failed?"暂时无法确认会话列表":"还没有侧边会话"}}</strong><p>侧边会话与主对话共享同一套输入与消息展示。可以引用主对话的若干轮作为上下文，用来开启子任务。</p>
      <NButton v-if="!loading&&!failed" size="small" :disabled="creating" @click="ops.create">新建侧边会话</NButton></div></div>
    <NModal v-if="target" show preset="dialog" title="永久删除这个侧边会话？" :content="[target.title,c.state.running?'将先停止运行。':'','删除后无法恢复。'].join(' ')"
      positive-text="删除" negative-text="取消" type="error" :loading="removing" :mask-closable="false" :closable="!removing" :close-on-esc="!removing" @update:show="v=>{if(!v&&!removing)target=undefined}" @positive-click="remove"/>
    <NativeUndo v-if="props.visible" :host="undo"/>
  </section>
</template>
