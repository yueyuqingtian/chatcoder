<script setup lang="ts">
import ThinkingRow from "./ThinkingRow.vue";
import Glyph from "../design/atoms/Glyph.vue";
import { computed } from "vue";
import type { MessageOut } from "@chatcoder/shared";
import { isCheckpointSummary } from "../core/compactCard";
import { dismissError, errorKey, isErrorDismissed } from "../core/dismissedErrors";
import { previewApi, resolveFileUrl } from "../../../client/src/api/client";
import { safeMediaUrl } from "../core/miniChat";
import { openGallery } from "../design/lightboxStore";
import { DividerLine, NoticeLine } from "../transcript-extras/SystemRows";
import { CopyText, Markup } from "./markup";
import NativeCompactCard from "./NativeCompactCard.vue";
import NativeErrorCard from "./NativeErrorCard.vue";
import { isThought, systemLabel, textOf, type Row } from "./records";
import PromptBubble from "./PromptBubble.vue";
import { messageTime, raw, rowIcons } from "./rowModel";
import type { NativeTranscriptModel } from "./types";

const props = defineProps<{ msg: MessageOut; row: Row; model: NativeTranscriptModel; expanded?:boolean; hit?: number }>();
defineEmits<{thoughtChange:[value:boolean]}>();
const en = computed(() => !!props.model.en);
const content = computed(() => props.msg.content ?? {});
const value = computed(() => textOf(props.msg));
const thoughtValue = computed(() => {
  if (!isThought(props.msg)) return "";
  const rawThought = content.value.thinking;
  return (value.value || (typeof rawThought === "string" ? rawThought : raw(rawThought))).trim();
});
const label = computed(() => systemLabel(props.msg, en.value));
const systemId = computed(() => "line-" + props.msg.session_id + "-" + props.msg.id);
const attrs = computed(() => ({ "data-message-id": props.msg.id, "data-find-hit": props.hit === props.msg.id || undefined, tabindex: -1 }));
const notice = computed(() => value.value.replace(/^\[系统通知\]\s*/, ""));
function isLocalAbsPath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");
}
function parseUploadUrl(url: string): { fileId: string; filename: string } | null {
  const m = /^\/api\/uploads\/([a-fA-F0-9]{8,32})\/([^/?#]+)/.exec(url);
  if (!m) return null;
  try { return { fileId: m[1], filename: decodeURIComponent(m[2]) }; } catch { return null; }
}
const attachments = computed(() => {
  const list = Array.isArray(content.value.attachments) ? content.value.attachments : [];
  return list.map((a, idx) => {
    const obj = (a && typeof a === "object" ? a : {}) as Record<string, unknown>;
    const rawAbs = typeof obj.abs_path === "string" && obj.abs_path.trim()
      ? obj.abs_path.trim()
      : (typeof obj.path === "string" && isLocalAbsPath(obj.path.trim()) ? obj.path.trim() : "");
    const rawName = String(obj.filename ?? obj.name ?? (rawAbs ? rawAbs.split(/[\\/]/).pop() : obj.path) ?? `附件 ${idx + 1}`);
    const rawUrl = typeof obj.url === "string" ? obj.url : typeof obj.preview_url === "string" ? obj.preview_url : "";
    const mime = String(obj.mime_type ?? obj.content_type ?? "");
    const isImage = mime.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|svg|avif)$/i.test(rawName);
    const bytes = typeof obj.size === "number" ? obj.size : 0;
    const sizeText = bytes >= 1024 * 1024 ? `${(bytes / 1024 / 1024).toFixed(1)} MB` : bytes >= 1024 ? `${Math.round(bytes / 1024)} KB` : bytes > 0 ? `${bytes} B` : "";
    const fileId = typeof obj.file_id === "string" ? obj.file_id.trim() : "";
    const upload = parseUploadUrl(rawUrl);
    const url = !isImage ? "" : fileId && props.msg.id > 0 ? previewApi.contentUrl({
      source: "attachment", session_id: props.msg.session_id, message_id: props.msg.id, file_id: fileId,
    }) : rawAbs ? previewApi.contentUrl({
      source: "local_ref", session_id: props.msg.session_id, path: rawAbs,
    }) : rawUrl.startsWith("/api/uploads/") ? safeMediaUrl(rawUrl, resolveFileUrl) : "";
    const previewable = Boolean((fileId && props.msg.id > 0) || rawAbs || upload);
    return { name: rawName, url, isImage, sizeText, fileId, absPath: rawAbs, upload, previewable };
  });
});
const images = computed(()=>attachments.value.filter(a=>a.isImage && a.url));
const files = computed(()=>attachments.value.filter(a=>!a.isImage || !a.url));
function openFileAttachment(att: typeof attachments.value[number]) {
  if (!att.previewable) return;
  if (att.fileId && props.msg.id > 0) {
    props.model.onAction("open-attachment", { sessionId: props.msg.session_id, messageId: props.msg.id, fileId: att.fileId, name: att.name });
  } else if (att.absPath) {
    props.model.onAction("open-attachment", { sessionId: props.msg.session_id, messageId: props.msg.id, localPath: att.absPath, name: att.name });
  } else if (att.upload) {
    props.model.onAction("open-attachment", { sessionId: props.msg.session_id, messageId: props.msg.id, uploadId: att.upload.fileId, uploadName: att.upload.filename, name: att.name });
  }
}
function showAttachment(index:number){
  openGallery(images.value.map(a=>({src:a.url,alt:a.name})),index);
}
const refs = computed(() => {
  const named = Array.isArray(content.value.refs) ? content.value.refs : [];
  const msg=props.msg;
  return named.map((a,index)=>{
    const kind=String(a?.kind??"file"),value=String(a?.value??a?.path??"");
    const label=String(a?.label??a?.filename??value);
    const hint=kind==="session"?[a?.project_label,label,"#"+value].filter(Boolean).join(" · "):value||label;
    const open=msg.sender_type==="user"&&value&&["file","dir","session"].includes(kind)&&!props.model.childThreadReader
      ?()=>props.model.onAction("open-reference",{sessionId:msg.session_id,messageId:msg.id,index}):undefined;
    return {kind,label,hint,open};
  }).filter(n=>n.label);
});
const stamp = computed(() => messageTime(props.msg, en.value));
const traceKey = computed(() => String(content.value.call_key ?? ""));
const detail = computed(() => {
  const c = content.value;
  return props.msg.msg_type === "tool_call" ? raw(c.args ?? c.arguments ?? c)
    : props.msg.msg_type === "tool_result" ? raw(c.output ?? c.error ?? c) : value.value || raw(c);
});
const workflow = { name: "workflow", d: "M4 4h6v6H4zM14 14h6v6h-6zM7 10v7h7", size: 16, stroke: 1.7 };

// ── 分类错误卡片（plan-retry-ui-23 / plan-wbagy23：对齐老版持久化叉掉，切换会话或重启不复现）──
const errRaw = computed(() => value.value || raw(content.value.error ?? content.value));
const errIdentity = computed(() => errorKey(props.msg.id, errRaw.value));
const errDismissed = computed(() => isErrorDismissed(errIdentity.value));
const errRetryPayload = computed(() => {
  const tid = props.msg.turn_id;
  const uid = props.row.turn?.user_message_id;
  const userMsg = uid != null
    ? props.model.messages.find(m => m.id === uid)
    : props.model.messages.find(m => m.turn_id === tid && m.sender_type === "user" && m.msg_type === "text");
  const txt = userMsg ? textOf(userMsg) : "";
  if (!userMsg || !txt || !props.row.turn || props.row.turn.inherited) return null;
  if (props.model.singleUseFiles && Array.isArray(userMsg.content?.attachments) && userMsg.content.attachments.length) return null;
  return {
    sessionId: props.msg.session_id,
    turnId: tid,
    messageId: userMsg.id,
    text: txt,
    attachments: Array.isArray(userMsg.content?.attachments) ? userMsg.content.attachments : undefined,
    refs: Array.isArray(userMsg.content?.refs) ? userMsg.content.refs : undefined,
  };
});
function dismissInlineError() {
  dismissError(errIdentity.value);
  if (props.msg.turn_id != null && props.msg.turn_id === props.model.errorTurnId) {
    props.model.onAction("dismiss-error", { sessionId: props.msg.session_id });
  }
}
</script>

<template>
  <div v-if="content.workflow_wakeup" v-bind="attrs">
    <NoticeLine :id="systemId" :en="en" :title="notice.split(/[，。\n]/, 1)[0] || label" :body="notice" :workflow="workflow" />
  </div>
  <template v-else-if="msg.msg_type === 'plan' || msg.msg_type === 'artifact' || msg.msg_type === 'task_card' || (msg.sender_type === 'system' && content.divider === 'fork')" />
  <!-- plan-msgfix23：检查点同样以 sender_type='system' 落库，必须先于下方系统分隔线分支判定。 -->
  <NativeCompactCard v-else-if="isCheckpointSummary(msg)" :msg="msg" :model="model" :hit="hit" />
  <div v-else-if="label || msg.msg_type === 'system' || msg.sender_type === 'system'" v-bind="attrs">
    <DividerLine :id="systemId" :en="en" :kind="label ? 'subagent-wakeup-divider' : ''" :label="label || value || raw(content)" />
  </div>
  <ThinkingRow v-else-if="isThought(msg) && thoughtValue" v-bind="attrs" :text="thoughtValue" :en="en"
    :expanded="expanded" :forced="hit===msg.id" @change="$emit('thoughtChange',$event)"/>
  <section v-else-if="msg.sender_type === 'user'" v-bind="attrs" class="turn-item-user ntr-user">
    <div v-if="images.length" class="msg-image-grid">
      <button v-for="(att,idx) in images" :key="att.fileId||idx" class="btn btn-ghost msg-image-thumb-wrap"
        type="button" :aria-label="'查看原图 '+att.name" @click="showAttachment(idx)">
        <img class="msg-image-thumb" :src="att.url" :alt="att.name" loading="lazy"/>
        <span v-if="att.sizeText" class="msg-image-meta">{{att.sizeText}}</span>
      </button>
    </div>
    <PromptBubble v-if="value||refs.length" :identity="msg.session_id+':'+msg.id" :text="value" :notes="refs" :reveal="hit===msg.id"/>
    <div v-if="files.length" class="ntr-attach-row">
      <button v-for="(att,idx) in files" :key="att.fileId||att.absPath||idx" type="button" class="attach-card ntr-attach-chip"
        :disabled="!att.previewable" :aria-label="'预览附件 '+att.name"
        @click="openFileAttachment(att)">
        <span class="attach-card-icon"><Glyph path="M21.4 11.6 12 21a6 6 0 0 1-8.5-8.5L14 2a4 4 0 1 1 5.7 5.7L9.2 18.2a2 2 0 1 1-2.8-2.8L16 5.8" :size="14"/></span>
        <span class="attach-card-name">{{att.name}}</span>
        <span v-if="att.sizeText" class="attach-card-size">{{att.sizeText}}</span>
      </button>
    </div>
    <div class="msg-actions scope-user" :data-owner="msg.id" data-actions="vue">
      <time v-if="stamp" class="msg-timestamp" :datetime="stamp.datetime" :aria-label="stamp.label">{{ stamp.short }}</time>
      <div class="msg-action-buttons" role="group" aria-label="提问操作">
      <CopyText :text="value" :en="en" />
      <button v-if="refs.length && row.turn?.user_message_id && row.turn.user_message_id!==msg.id && !model.childThreadReader && !model.embedded"
        type="button" class="btn btn-ghost btn-xs" @click="model.onAction('restore-input',{sessionId:msg.session_id,messageId:msg.id})">重新编辑</button>
      <button v-if="!model.childThreadReader && row.turn && row.turn.status !== 'rolled_back'" type="button" class="btn btn-ghost btn-xs btn-icon-only msg-action danger"
        :disabled="model.running || model.disabled || row.turn.inherited || !!content.fork_history" :data-tip="en ? 'Undo' : '撤销'"
        :aria-label="en ? 'Undo this turn and subsequent changes' : '撤销该轮及之后的对话与改动'"
        @click="model.onAction('rollback', { sessionId: msg.session_id, turnId: msg.turn_id })">
        <svg class="ic" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.96"
          stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path :d="rowIcons.undo" /></svg>
      </button>
      </div>
    </div>
  </section>
  <section v-else-if="msg.msg_type === 'prompt'" v-bind="attrs" class="turn-item-user ntr-user">
    <PromptBubble :identity="msg.session_id+':'+msg.id" :text="value || raw(content.prompt ?? content)" :notes="refs" :reveal="hit===msg.id"/>
  </section>
  <section v-else-if="(msg.msg_type === 'text' || msg.msg_type === 'summary') && (value.trim() || raw(content.summary).trim())" v-bind="attrs" class="turn-agent-text ntr-reply">
    <Markup :source="value || raw(content.summary)" :model="model" :archive="msg" />
  </section>
  <div v-else-if="msg.msg_type === 'error' && !errDismissed" v-bind="attrs">
    <NativeErrorCard :text="errRaw" :en="en" variant="inline"
      :can-retry="!model.running && !model.childThreadReader && !model.localSendOnly && !!errRetryPayload"
      :can-dismiss="!model.childThreadReader"
      @retry="errRetryPayload && model.onAction('retry', errRetryPayload)"
      @dismiss="dismissInlineError" />
  </div>
  <!-- plan-msgfix23：兜底追踪块仅保留给孤立工具消息，避免未知元消息（如 tool_group/approval）暴露原始 JSON。 -->
  <details v-else-if="(msg.msg_type === 'tool_call' || msg.msg_type === 'tool_result') && content.thinking !== true" v-bind="attrs" class="ntr-trace">
    <summary>{{ String(content.tool ?? content.title ?? msg.msg_type) }}{{ content.duration_ms != null ? " · " + content.duration_ms + " ms" : "" }}</summary>
    <pre>{{ detail }}</pre><pre v-if="traceKey && model.toolOutput?.[traceKey]">{{ model.toolOutput[traceKey] }}</pre>
  </details>
</template>

<style scoped>
.ntr-bubble-preview { white-space: pre-wrap; word-break: break-word; }
.ntr-bubble-toggle { margin-top: 4px; }
.ntr-attach-row { display:flex; justify-content:flex-end; flex-wrap:wrap; gap:8px; margin-top:8px; max-width:100%; }
.ntr-attach-row .attach-card.ntr-attach-chip {
  appearance:none;
  display:inline-flex;
  align-items:center;
  gap:8px;
  height:auto;
  min-height:34px;
  max-width:min(320px,100%);
  margin:0;
  padding:5px 10px 5px 6px;
  border:1px solid var(--border);
  border-radius:var(--r-md);
  background:var(--bg-elevated,var(--bg-panel));
  color:var(--text-1);
  font:inherit;
  line-height:1.35;
  text-align:start;
  box-shadow:none;
  cursor:pointer;
  transition:background-color var(--dur-1,140ms) var(--ease-standard,ease),border-color var(--dur-1,140ms) var(--ease-standard,ease);
}
.ntr-attach-row .attach-card.ntr-attach-chip:hover:not(:disabled) {
  background:var(--bg-hover);
  border-color:var(--border-strong,var(--accent));
  transform:none;
  box-shadow:none;
}
.ntr-attach-row .attach-card.ntr-attach-chip:disabled { cursor:default; opacity:0.65; }
.ntr-attach-row .attach-card.ntr-attach-chip .attach-card-icon {
  width:24px;
  height:24px;
  border-radius:var(--r-md);
  background:var(--accent-soft,color-mix(in oklab,var(--accent) 12%,transparent));
  color:var(--accent,var(--text-2));
}
.msg-image-grid .msg-image-thumb-wrap { height:auto; padding:0; }
</style>
