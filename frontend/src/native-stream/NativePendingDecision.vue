<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NButton, NCollapseTransition, NDropdown, NInput, NTooltip } from "naive-ui";
import { resolveFileUrl } from "../../../client/src/api/client";
import { fileDiskPath, uploadTurnFile } from "../native/textFiles";
import { answerFiles, attachToQuestion, emptyFiles } from "./questionAttachments";
import { GLYPHS } from "../../../client/src/components/iconkit/glyphs";
import Glyph from "../design/atoms/Glyph.vue";
import { actionIcon } from "./processPresentation";
import { labels } from "./tools";
import type { NativeApproval, NativeTranscriptModel } from "./types";
import { answerCache, questions, read, type Entry } from "./decisionDraft";

const FIELD_LABELS: Record<string, string> = {
  command: "命令",
  path: "路径",
  file_path: "文件路径",
  cwd: "工作目录",
  url: "地址",
  pattern: "匹配模式",
  mode: "模式",
  query: "检索词",
  old_text: "原文片段",
  new_text: "替换片段",
  timeout: "超时(秒)",
};

const props = defineProps<{ model: NativeTranscriptModel; request: NativeApproval }>();
const allApprovals = computed(() => (props.model.approvals ?? [props.request]).filter(x=>x.sessionId===props.model.sessionId));
const activeId = ref(props.request.id);
const current = computed<NativeApproval>(
  () => allApprovals.value.find(x => x.id === activeId.value) ?? props.request,
);
watch(() => props.request.id, (id) => {
  if (!allApprovals.value.some(x => x.id === activeId.value)) activeId.value = id;
});
watch(allApprovals, (list) => {
  if (list.length && !list.some(x => x.id === activeId.value)) activeId.value = list[0].id;
});

const en = computed(() => !!props.model.en);
const waiting = ref(false);
const timeout = ref(false);
const explainOpen = ref(false);
const explaining = ref(false);
let explainTimer:number|undefined;
const argsOpen=ref(false);
const rememberScope = ref<"none" | "session" | "global">("none");

const detail = computed(() => current.value.detail);
const question = computed(() => detail.value.kind === "question");
const items = computed(() => questions(detail.value.questions));
const values = ref<Entry[]>([]);
const step = ref(0);
const card = ref<HTMLElement>();
const body = ref<HTMLElement>();
const titleEl = ref<HTMLElement>();
const titleTip = ref<{ setShow: (v: boolean) => void }>();
const titleTipOpen = ref(false);
const titleTipStyle = { maxWidth: "min(640px, calc(100vw - 32px))", maxHeight: "min(45vh, 360px)" };
const titleTipContentStyle = { whiteSpace: "pre-wrap" as const, overflowWrap: "anywhere" as const, lineHeight: "1.55" };
// plan-qtip-1229：仅在问题标题被两行省略时弹出完整内容；已打开态不禁用，避免窗口变宽后 mouseleave 被拦截导致浮层残留。
const isTitleTruncated = () => {
  const el = titleEl.value;
  return !!el && (el.scrollHeight > el.clientHeight + 1 || el.scrollWidth > el.clientWidth + 1);
};
const isTitleTipDisabled = () => !titleTipOpen.value && !isTitleTruncated();
function closeTitleTip() {
  titleTipOpen.value = false;
  titleTip.value?.setShow(false);
}
const fileInput = ref<HTMLInputElement>();
const fileState = ref(emptyFiles());
const stepFiles = computed(() => fileState.value.groups);
const uploading = computed(() => fileState.value.pending > 0);
const uploadErr = computed(() => fileState.value.failures[step.value] ?? "");
const incomplete = computed(() => uploading.value || Object.keys(fileState.value.failures).length > 0);
// plan-flow22-1 换题或查看解释时从首行开始阅读，长参数的滚动位置不能遮住新内容。
watch([step,()=>current.value.id,explainOpen],()=>{
  if(body.value)body.value.scrollTop=0;
},{flush:"post"});
let timer: number | undefined;
const at = computed(() => items.value[step.value]);
watch([step, () => current.value.id, () => at.value?.label], closeTitleTip);
const currentFiles = computed(() => stepFiles.value[step.value] ?? []);
const hasAnswer = computed(() => !!(values.value[step.value]?.choices.length || values.value[step.value]?.text.trim() || currentFiles.value.length));
async function addFiles(files: File[]) {
  const req = current.value, sid = req.sessionId, model = req.detail.model_id;
  const index = step.value, state = fileState.value;
  if (!files.length || !sid || waiting.value || uploading.value) return;
  if (typeof model !== "number" || !Number.isSafeInteger(model) || model < 1) {
    state.failures[index] = "当前提问没有可核对的模型信息，请刷新待处理项。";
    return;
  }
  const draft = answerCache(props.model).get(sid + ":" + req.id);
  const owns = () => !!draft && draft.files === state &&
    answerCache(props.model).get(sid + ":" + req.id) === draft;
  await attachToQuestion(state,index,files,async file=>{
    const diskPath=fileDiskPath(file);
    if(diskPath){
      const isImg=/\.(?:png|jpe?g|jfif|webp|gif|bmp)$/i.test(file.name)||file.type.startsWith("image/");
      return {filename:file.name,size:file.size,type:isImg?"image":"file",path:diskPath,local_path:diskPath};
    }
    return uploadTurnFile(file,sid,model,owns);
  },owns);
}
function removeFile(idx: number) {
  const prev = stepFiles.value[step.value] ?? [];
  fileState.value.groups[step.value] = prev.filter((_, i) => i !== idx);
}
function onFileChange(e: Event) {
  const input = e.currentTarget as HTMLInputElement;
  const list = Array.from(input.files ?? []);
  input.value = "";
  void addFiles(list);
}
function onCustomPaste(e: ClipboardEvent) {
  const items = Array.from(e.clipboardData?.items ?? []);
  const files = items.filter((it) => it.kind === "file").map((it) => it.getAsFile()).filter((f): f is File => !!f);
  if (files.length) {
    e.preventDefault();
    void addFiles(files);
  }
}
function go(index:number) {
  const active = current.value;
  if (waiting.value || index < 0 || index >= items.value.length) return;
  step.value=index;
  const saved=answerCache(props.model).get(active.sessionId+":"+active.id);
  if(saved) saved.step=index;
}
function advance() {
  if(waiting.value || uploading.value || !hasAnswer.value) return;
  const failed = Object.keys(fileState.value.failures)[0];
  if (failed !== undefined) { go(Number(failed)); return; }
  if(step.value+1<items.value.length) go(step.value+1);
  else {
    const missing=items.value.findIndex((_,i)=>!values.value[i]?.choices.length && !values.value[i]?.text.trim() && !(stepFiles.value[i]?.length));
    if(missing<0) void submit(true);
    else go(missing);
  }
}

function syncDraft() {
  const req = current.value;
  const list = questions(req.detail.questions);
  const identity = req.sessionId + ":" + req.id;
  const signature = JSON.stringify([list,req.detail.turn_id,req.detail.model_id]);
  const drafts = answerCache(props.model);
  const previous = drafts.get(identity);
  values.value = previous?.signature === signature ? previous.values : list.map(() => ({ choices: [], text: "" }));
  step.value=previous?.signature===signature ? Math.max(0,Math.min(previous.step,list.length-1)) : 0;
  fileState.value=previous?.signature===signature && previous.files ? previous.files : emptyFiles();
  if (previous?.signature!==signature) drafts.set(identity, { signature, values: values.value, step:step.value, files:fileState.value });
  else previous.files=fileState.value;
  window.clearTimeout(timer);
  if (drafts.size > 32) drafts.delete(drafts.keys().next().value!);
  waiting.value = false;
  timeout.value = false;
  window.clearTimeout(explainTimer);
  argsOpen.value=false;
  explainOpen.value = false;
  explaining.value = false;
  rememberScope.value = "none";
}
watch([()=>current.value.sessionId,()=>current.value.id,()=>JSON.stringify(items.value)], syncDraft, { immediate: true });

const tool = computed(() => read(detail.value.tool));
const toolName = computed(()=>labels[tool.value]?.[en.value?1:0]||tool.value||(en.value?"Tool":"工具"));
const fromSubagent = computed(() => read(detail.value.from_subagent) || (detail.value.is_subagent===true ? read(detail.value.agent_name) : ""));
const isOutsideRead = computed(() => detail.value.outside_workspace === true || detail.value.is_outside_read === true);
const riskLevel = computed(() => read(current.value.explanation?.risk) || read(detail.value.risk));
const riskLabel = computed(() => {
  const r = riskLevel.value.toLowerCase();
  if (r === "high") return en.value ? "High risk" : "高风险";
  if (r === "medium") return en.value ? "Medium risk" : "中风险";
  if (r === "low") return en.value ? "Low risk" : "低风险";
  return "";
});
const argRows = computed(() => {
  const raw = detail.value.args;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return [];
  return Object.entries(raw as Record<string, unknown>)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => ({
      key: k,
      label: FIELD_LABELS[k] ?? k,
      value: typeof v === "string" ? v : JSON.stringify(v),
    }));
});
const command = computed(()=>read(detail.value.command)||argRows.value.find(x=>x.key==="command")?.value);
const mainArgs = computed(()=>{
  const rows=argRows.value.filter(x=>["cwd","path","file_path","url","pattern","query"].includes(x.key));
  const path=read(detail.value.path);
  if(path&&!rows.some(x=>x.value===path))rows.unshift({label:"路径",key:"path",value:path});
  return rows;
});
const description=computed(()=>read(detail.value.description)||read(detail.value.summary));
const title = computed(() => read(detail.value.summary) || (question.value ? (en.value ? "Question" : "请回答") : (en.value ? "Review tool call" : "核对工具请求")));
const error = computed(() => timeout.value ? (en.value ? "No receipt yet. Verify before retrying." : "尚未收到回执，请核对后再提交。") : current.value.error);
const response = computed(() => {
  const result: Record<string, string | string[]> = {};
  if (!items.value.length) return;
  for (let i = 0; i < items.value.length; i++) {
    const { choices, text } = values.value[i] ?? { choices: [], text: "" };
    const ordered=items.value[i].options.filter(o=>choices.includes(o));
    const attached = stepFiles.value[i] ?? [];
    const attachFallback = !ordered.length && !text.trim() && attached.length ? `已附 ${attached.length} 个附件` : "";
    const all = [...new Set([...ordered, text.trim() || attachFallback].filter(Boolean))];
    if (!all.length || all.length > 64) return;
    result[i] = items.value[i].multiple ? all : all[0];
  }
  return result;
});
const approvable = computed(() => question.value ? !!response.value && !incomplete.value : detail.value.kind === "tool_call" && !!tool.value);
watch(current, (req) => {
  if (req.error && waiting.value) { window.clearTimeout(timer); waiting.value=false; timeout.value=false; }
});
const allowOptions = computed(() => [
  { label: en.value ? "Allow once" : "仅允许这一次", key: "none" },
  { label: en.value ? "Always allow in this session" : "本会话内始终允许", key: "session" },
  { label: en.value ? "Always allow globally" : "所有会话始终允许", key: "global" },
]);
const allowLabel = computed(() => {
  if (question.value) return en.value ? "Reply" : "提交回答";
  if (rememberScope.value === "session") return en.value ? "Allow (session)" : "本会话内允许";
  if (rememberScope.value === "global") return en.value ? "Allow (global)" : "所有会话允许";
  return en.value ? "Allow once" : "仅允许这一次";
});

function choose(i: number, choice: string) {
  if (waiting.value || !values.value[i]) return;
  const entry = values.value[i];
  if (!items.value[i].multiple) { entry.choices = [choice]; entry.text = ""; advance(); return; }
  entry.choices = entry.choices.includes(choice) ? entry.choices.filter(v => v !== choice) : [...entry.choices, choice];
}
function type(i: number, text: string) {
  if (waiting.value || !values.value[i]) return;
  const entry = values.value[i];
  entry.text = text;
  if (text.trim() && !items.value[i].multiple) entry.choices = [];
}
async function toggleExplain() {
  explainOpen.value = !explainOpen.value;
  if (explainOpen.value && !current.value.explanation?.summary && !explaining.value) {
    const request=current.value;
    explaining.value=true;
    window.clearTimeout(explainTimer);
    // plan-r0108-4：推理模型解释需要更充裕的等待窗口（对齐后端 30s 超时）。
    explainTimer=window.setTimeout(()=>{explaining.value=false;},32000);
    try {
      await props.model.onAction("approval-explain", { sessionId: request.sessionId, approval_id: request.id });
    } catch {
      if(current.value.id===request.id&&current.value.sessionId===request.sessionId)explaining.value=false;
    }
  }
}
async function retryExplain() {
  if (explaining.value) return;
  const request = current.value;
  explainOpen.value = true;
  explaining.value = true;
  window.clearTimeout(explainTimer);
  explainTimer = window.setTimeout(() => { explaining.value = false; }, 32000);
  try {
    await props.model.onAction("approval-explain", { sessionId: request.sessionId, approval_id: request.id });
  } catch {
    if (current.value.id === request.id && current.value.sessionId === request.sessionId) explaining.value = false;
  }
}
watch(() => current.value.explanation, (ex) => {
  if (ex?.summary || ex?.delta) {
    window.clearTimeout(explainTimer);
    explaining.value = false;
  }
});
async function submit(approved: boolean, overrideScope?: "none" | "session" | "global") {
  const req = current.value;
  if (waiting.value || req.sessionId !== props.model.sessionId || (approved && !approvable.value)) return;
  const scope = overrideScope ?? rememberScope.value;
  waiting.value = true;
  timeout.value = false;
  timer = window.setTimeout(() => { waiting.value = false; timeout.value = true; }, 10000);
  try {
    await props.model.onAction("approval", {
      sessionId: req.sessionId,
      approval_id: req.id,
      approved,
      answer: approved && question.value ? response.value : undefined,
      answer_attachments: approved && question.value ? answerFiles(fileState.value) : undefined,
      remember: !question.value && approved && scope !== "none",
      remember_scope: scope === "global" ? "global" : "session",
    });
  } catch {
    if(current.value.sessionId!==req.sessionId || current.value.id!==req.id)return;
    window.clearTimeout(timer);
    waiting.value = false;
    timeout.value = true;
  }
}
function onAllowMenu(key: string) {
  if (key === "none" || key === "session" || key === "global") {
    rememberScope.value = key;
    void submit(true, key);
  }
}
function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && titleTipOpen.value && !e.defaultPrevented && !e.isComposing) {
    e.preventDefault();
    closeTitleTip();
    return;
  }
  const target=e.target as HTMLElement|null;
  if(!question.value||waiting.value||!at.value||e.defaultPrevented||e.isComposing||e.repeat||e.ctrlKey||e.metaKey||e.altKey) return;
  if(!card.value?.isConnected||!card.value.getClientRects().length||current.value.sessionId!==props.model.sessionId)return;
  if(target && target!==document.body && !card.value.contains(target)) return;
  if(target===document.body&&Array.from(document.querySelectorAll<HTMLElement>("[data-question-pending]")).filter(x=>x.getClientRects().length).length!==1)return;
  if(target?.closest("input,textarea,[contenteditable=true]")){
    if(target.matches(".ntr-custom textarea")&&e.key==="Enter"&&!e.shiftKey&&hasAnswer.value){e.preventDefault();advance();}
    return;
  }
  if(e.key==="Enter"&&!e.shiftKey&&!target?.closest("button")&&hasAnswer.value){
    e.preventDefault();
    advance();
  }else if(/^[1-9]$/.test(e.key)){
    const choice=at.value.options[Number(e.key)-1];
    if(choice){e.preventDefault();choose(step.value,choice);}
  } else if(e.key==="ArrowDown"||e.key==="ArrowUp"){
    const opts=Array.from(card.value?.querySelectorAll<HTMLElement>(".ntr-choices button:not(:disabled),.ntr-custom textarea")??[]);
    if(!opts.length)return;
    const index=opts.indexOf(document.activeElement as HTMLElement);
    e.preventDefault();
    opts[(index<0?(e.key==="ArrowDown"?0:opts.length-1):(index+(e.key==="ArrowDown"?1:-1)+opts.length)%opts.length)].focus();
  }
}
onMounted(() => window.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => {
  window.clearTimeout(explainTimer);
  window.clearTimeout(timer);
  window.removeEventListener("keydown", onKeydown);
  if (current.value.sessionId === props.model.sessionId && !props.model.approvals?.some(x => x.id === current.value.id)) {
    answerCache(props.model).delete(current.value.sessionId + ":" + current.value.id);
  }
});
</script>

<template>
  <section ref="card" class="ntr-decision" :class="question?'composer-question-wizard':'composer-approval-card'" :aria-label="title" :data-question-pending="question||undefined">
    <div v-if="allApprovals.length > 1" class="ntr-decision-tabs" role="tablist">
      <button v-for="(ap, idx) in allApprovals" :key="ap.id" type="button" role="tab"
        class="btn btn-xs btn-ghost ntr-decision-tab" :class="{ 'is-active': ap.id === current.id }"
        :aria-selected="ap.id === current.id" @click="activeId = ap.id">
        #{{ idx + 1 }} {{ ap.detail.kind === 'question' ? (en ? 'Question' : '提问') : read(ap.detail.tool) || (en ? 'Tool' : '工具') }}
      </button>
    </div>
    <div ref="body" class="ntr-decision-body">
      <header v-if="!question" class="ntr-decision-head approval-head">
        <span class="approval-head-icon"><Glyph :path="actionIcon(tool).d" :size="16"/></span>
        <div class="approval-head-text">
          <span class="approval-head-tool">{{toolName}}</span>
          <span class="approval-head-action">{{en?'Requests permission':'请求授权'}}</span>
        </div>
        <span v-if="riskLabel" class="ntr-risk-pill" :data-risk="riskLevel.toLowerCase()">{{ riskLabel }}</span>
        <span v-if="allApprovals.length > 1" class="ntr-hint">{{ allApprovals.findIndex(x => x.id === current.id) + 1 }} / {{ allApprovals.length }}</span>
      </header>
      <div v-if="!question&&fromSubagent" class="approval-source-line">{{en?"From subagent ":"来自子代理 "}}{{fromSubagent}}</div>
      <div v-if="isOutsideRead" class="ntr-outside-warn" role="note">
        {{ en ? "Warning: target path is outside the current workspace." : "提示：该操作涉及当前工作区以外的路径，请核对后再放行。" }}
      </div>
      <template v-if="question">
        <div v-if="at" :key="step" class="ntr-field">
          <div class="question-wizard-header">
            <div class="question-wizard-title-group">
              <span class="question-wizard-tag">{{fromSubagent||'提问'}}</span>
              <NTooltip
                ref="titleTip"
                placement="top-start"
                :delay="250"
                scrollable
                :get-disabled="isTitleTipDisabled"
                :style="titleTipStyle"
                :content-style="titleTipContentStyle"
                @update:show="v => { titleTipOpen = v; }"
              >
                <template #trigger>
                  <span ref="titleEl" class="question-wizard-title-text">{{at.label}}</span>
                </template>
                {{at.label}}
              </NTooltip>
            </div>
            <div class="question-wizard-pager">
              <span v-if="at.options.length" class="question-wizard-mode" :class="{'is-multiple':at.multiple}">{{at.multiple?'多选':'单选'}}</span>
              <template v-if="items.length>1">
                <button type="button" class="btn btn-xs btn-ghost" aria-label="上一题" :disabled="waiting||step===0" @click="go(step-1)">‹</button>
                <span>{{step+1}} / {{items.length}}</span>
                <button type="button" class="btn btn-xs btn-ghost" aria-label="下一题" :disabled="waiting||step+1===items.length" @click="go(step+1)">›</button>
              </template>
            </div>
          </div>
          <div class="ntr-choices question-wizard-options" :aria-label="at.label">
            <button v-for="(choice,ci) in at.options" :key="choice" type="button" class="btn btn-ghost btn-xs question-wizard-opt-btn"
              :class="{selected:values[step]?.choices.includes(choice)}" :aria-pressed="values[step]?.choices.includes(choice)"
              :disabled="waiting" @click="choose(step,choice)">
              <span class="question-wizard-opt-num">{{ci+1}}.</span><span class="question-wizard-opt-text">{{choice}}</span>
              <span v-if="at.multiple||values[step]?.choices.includes(choice)" class="question-wizard-opt-check" aria-hidden="true">{{values[step]?.choices.includes(choice)?'✓':''}}</span>
            </button>
            <div v-if="at.free" class="ntr-custom question-wizard-custom-row" @paste="onCustomPaste">
              <div v-if="currentFiles.length || uploading" class="ntr-custom-files">
                <span v-for="(f, fi) in currentFiles" :key="f.file_id || fi" class="ntr-custom-chip">
                  <img v-if="(f.type === 'image' || f.mime_type?.startsWith('image/')) && f.url" :src="resolveFileUrl(f.url)" :alt="f.filename" class="ntr-custom-thumb" />
                  <span class="ntr-custom-chip-name">{{ f.filename }}</span>
                  <button type="button" class="ntr-custom-chip-del" :disabled="waiting" aria-label="移除附件" @click="removeFile(fi)">×</button>
                </span>
                <span v-if="uploading" class="ntr-hint">上传中…</span>
              </div>
              <div class="ntr-custom-line">
                <span v-if="at.options.length" class="question-wizard-opt-num">{{at.options.length+1}}.</span>
                <NInput type="textarea" :bordered="false" :autosize="{minRows:1,maxRows:4}" :value="values[step]?.text || ''"
                  :input-props="{'aria-label':at.label}" :disabled="waiting"
                  :placeholder="at.multiple ? '也可以补充自己的回答（支持粘贴图片/附件）' : '填写自己的回答（支持粘贴图片/附件）'" @update:value="value=>type(step,value)" />
                <NTooltip>
                  <template #trigger>
                    <button type="button" class="btn btn-ghost btn-xs btn-icon-only" aria-label="添加回答附件" :disabled="waiting || uploading" @click="fileInput?.click()">
                      <Glyph :path="GLYPHS.paperClip" :size="14" />
                    </button>
                  </template>
                  添加回答附件或图片
                </NTooltip>
                <input ref="fileInput" type="file" multiple hidden @change="onFileChange" />
              </div>
              <div v-if="uploadErr" class="ntr-error" role="alert">{{ uploadErr }}
                <NButton size="small" quaternary @click="delete fileState.failures[step]">忽略失败项</NButton>
              </div>
            </div>
          </div>
        </div>
        <div v-if="!items.length" role="alert">{{ en ? "Question unavailable" : "问题内容不完整，无法作答" }}</div>
      </template>
      <template v-else>
        <NCollapseTransition :show="explainOpen">
          <div class="ntr-decision-explain" role="note">
            <div v-if="current.explanation?.summary || current.explanation?.delta" class="ntr-explain-meta">
              <span class="ntr-explain-source" :class="{ 'is-model': current.explanation?.source === 'model' }">
                {{ current.explanation?.source === 'model'
                  ? `由 ${current.explanation.model_name || '会话模型'} 分析${current.explanation.reasoning_effort ? ' · ' + current.explanation.reasoning_effort : ''}`
                  : '规则分析' }}
              </span>
              <button v-if="current.explanation?.source !== 'model' && !explaining" type="button" class="btn btn-xs btn-ghost" @click="retryExplain">
                用模型重试
              </button>
            </div>
            <template v-if="current.explanation?.summary">
              <p class="ntr-explain-stream">{{ current.explanation.summary }}</p>
              <p v-if="current.explanation.advice" class="ntr-hint">{{ current.explanation.advice }}</p>
              <p v-if="current.explanation.note" class="ntr-hint">{{ current.explanation.note }}</p>
            </template>
            <p v-else-if="current.explanation?.delta" class="ntr-explain-stream">{{ current.explanation.delta }}</p>
            <p v-else class="ntr-hint">{{explaining?'正在调用模型分析…':'暂未收到解释，请收起后重试。'}}</p>
          </div>
        </NCollapseTransition>
        <div v-if="description&&description!==command" class="approval-description">{{ description }}</div>
        <div v-if="command" class="approval-cmd-block" tabindex="0"><code>{{command}}</code></div>
        <div v-if="mainArgs.length" class="approval-arg-rows">
          <div v-for="row in mainArgs" :key="row.key" class="approval-arg-row">
            <span class="approval-arg-label">{{row.label}}</span><code class="approval-arg-value">{{row.value}}</code>
          </div>
        </div>
        <div v-if="argRows.length" :key="current.id" class="ntr-arg-details">
          <button type="button" class="btn btn-xs btn-ghost" :aria-expanded="argsOpen" @click="argsOpen=!argsOpen">{{argsOpen?'收起参数':'完整工具参数'}} · {{argRows.length}}</button>
          <NCollapseTransition :show="argsOpen"><dl class="ntr-arg-list">
          <dt>工具</dt><dd><code>{{tool}}</code></dd>
          <template v-for="row in argRows" :key="row.key">
            <dt>{{ row.label }}</dt>
            <dd><code>{{ row.value }}</code></dd>
          </template>
          </dl></NCollapseTransition>
        </div>
      </template>
      <div v-if="error" class="ntr-error" role="alert">{{ error }}</div>
    </div>
    <footer class="ntr-decision-foot" :class="question?'question-wizard-footer':'approval-footer'">
      <span v-if="question" class="question-wizard-hint">{{at?.options.length?'数字键选择 · ':''}}Enter 提交{{items.length>1?'本题':''}}</span>
      <button v-else class="btn btn-ghost btn-sm" :aria-expanded="explainOpen" :disabled="waiting" @click="toggleExplain"><Glyph path="M12 16v.01M9 9a3 3 0 1 1 4.7 2.5Q12 12.6 12 14M21 12a9 9 0 1 1-18 0 9 9 0 1 1 18 0" :size="14"/>{{explainOpen?'收起解释':'解释'}}</button>
      <div class="ntr-decision-actions">
        <NButton size="small" quaternary :disabled="waiting" @click="submit(false)">{{ question ? (en ? "Skip" : "跳过") : (en ? "Deny" : "拒绝") }}</NButton>
        <template v-if="question">
          <NButton v-if="step>0" size="small" quaternary :disabled="waiting" @click="go(step-1)">{{ en?'Back':'上一题' }}</NButton>
          <NButton size="small" type="primary" :loading="waiting" :disabled="waiting || uploading || !hasAnswer" @click="advance">{{ step+1<items.length ? (en?'Next':'下一题') : allowLabel }}</NButton>
        </template>
        <template v-else>
          <NButton size="small" type="primary" :loading="waiting" :disabled="waiting || !approvable" @click="submit(true)">{{ allowLabel }}</NButton>
          <NDropdown trigger="click" :options="allowOptions" @select="onAllowMenu">
            <NButton size="small" secondary :disabled="waiting || !approvable" :aria-label="en ? 'More allow options' : '更多允许选项'">▾</NButton>
          </NDropdown>
        </template>
      </div>
    </footer>
  </section>
</template>

<style scoped>
.ntr-decision.composer-question-wizard,.ntr-decision.composer-approval-card {
  max-height:min(52dvh,560px);border-radius:var(--r-lg);padding:14px 16px;gap:10px;
  background:var(--bg-elevated);border:1px solid var(--border);box-shadow:var(--shadow-sm);line-height:1.55;
}
/* plan-r0108-13：位于 .writing-surface 内时显式清零 translate 防止二次位移，并补齐轻量入场过渡。 */
.writing-surface > .ntr-decision {width:100%;max-width:100%;min-width:0;box-sizing:border-box;right:auto;margin:0;contain:none;translate:none;animation:ntr-decision-in var(--dur-2,160ms) var(--ease-emphasized-decel,cubic-bezier(.16,1,.3,1)) both}
@keyframes ntr-decision-in { from { opacity: 0; transform: translateY(calc(4px * var(--motion-dist, 1))); } }
@media (prefers-reduced-motion: reduce) { .writing-surface > .ntr-decision { animation: none; } }
.ntr-decision .ntr-decision-body {padding:0;min-width:0;display:flex;flex-direction:column;gap:8px}
.ntr-decision-body>* {flex-shrink:0;min-width:0;max-width:100%}
.ntr-field {display:grid;grid-template-columns:minmax(0,1fr);min-width:0;gap:10px;margin:0;padding:0}
.question-wizard-header {flex-wrap:wrap;min-width:0}
.question-wizard-tag {max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.question-wizard-title-group {flex:1 1 200px;min-width:0;align-items:baseline}
.ntr-field .question-wizard-title-text {white-space:pre-wrap;overflow-wrap:anywhere;line-height:1.55}
.ntr-field .question-wizard-options {display:flex;align-items:stretch;flex-direction:column;flex-wrap:nowrap;gap:6px;min-width:0;max-width:100%}
.ntr-field .question-wizard-opt-btn {height:auto;max-width:100%;min-width:0;box-sizing:border-box;justify-content:flex-start;white-space:normal;line-height:var(--question-line-height);
  min-height:var(--question-control-height);padding:var(--question-row-inset) 12px;border:1px solid var(--border);border-radius:var(--r-md);
  background:var(--bg);color:var(--text-1);font-size:12.5px;text-align:left;gap:10px}
.ntr-field .question-wizard-opt-btn.selected {border-color:var(--accent);background:color-mix(in srgb,var(--accent) 10%,var(--bg))}
.ntr-field .question-wizard-opt-btn:hover {background:var(--bg-hover)}
.question-wizard-opt-text {overflow-wrap:anywhere;flex:1;white-space:pre-wrap;min-width:0}
.question-wizard-opt-check {flex:none;width:14px}
.ntr-field .ntr-custom {display:flex;flex-direction:column;gap:6px;padding:4px 10px;min-width:0;border-radius:var(--r-md);border:1px solid var(--border);background:var(--bg)}
.ntr-custom-line {display:flex;align-items:center;gap:8px;min-width:0}
.ntr-custom-files {display:flex;flex-wrap:wrap;gap:6px;align-items:center;padding-top:4px}
.ntr-custom-chip {display:inline-flex;align-items:center;gap:5px;padding:2px 7px;border-radius:var(--r-sm);background:var(--bg-elevated);border:1px solid var(--border);font-size:11.5px;max-width:200px}
.ntr-custom-thumb {width:20px;height:20px;object-fit:cover;border-radius:3px;flex-shrink:0}
.ntr-custom-chip-name {overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}
.ntr-custom-chip-del {border:0;background:transparent;color:var(--text-3);cursor:pointer;padding:0 2px;font-size:13px;line-height:1}
.ntr-custom-chip-del:hover {color:var(--error)}
.ntr-custom .n-input {flex:1;background:transparent;font-size:12.5px}
.ntr-custom :deep(.n-input__textarea-el) {padding-inline:2px}
.ntr-decision .ntr-decision-foot {margin:0;gap:8px;justify-content:space-between}
.ntr-decision .ntr-decision-actions {flex-wrap:wrap;gap:8px}
.ntr-decision-tabs { display: flex; flex-wrap: wrap; gap: 4px; padding: 6px 8px 0; }
.ntr-decision-tab { border: 1px solid var(--border); background: var(--bg-panel); color: var(--text-2); border-radius: 999px; font-size: 11.5px; line-height: 1.4; padding: 2px 9px; cursor: pointer; }
.ntr-decision-tab.is-active { background: var(--bg-elevated); color: var(--text-1); font-weight: 600; }
.ntr-decision-head { display: flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.ntr-outside-warn { padding: 6px 10px; border-radius: var(--r-md); background: var(--bg-elevated); border: 1px solid var(--warning, #d97706); color: var(--warning, #d97706); font-size: 12px; line-height: 1.45; }
.ntr-risk-pill { font-size: 11px; line-height: 1.4; padding: 1px 8px; border-radius: 999px; background: var(--bg-elevated); border: 1px solid var(--border); color: var(--text-2); }
.ntr-risk-pill[data-risk="high"] { color: var(--error); }
.ntr-risk-pill[data-risk="medium"] { color: var(--warning, #d97706); }
.ntr-decision .approval-head {justify-content:flex-start;line-height:1.55}
.approval-head .approval-head-text {flex-wrap:wrap}
.approval-head .ntr-risk-pill {margin-inline-start:auto}
.approval-description {font-size:var(--fs-sm);color:var(--text-2);white-space:pre-wrap}
.approval-cmd-block,.approval-arg-rows {overscroll-behavior:contain}
.approval-arg-value {min-width:0}
.ntr-arg-list { margin: 4px 0 0; display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 4px 10px; font-size: 12px; line-height: 1.5; background: var(--bg-elevated); padding: 8px 10px; border-radius: var(--r-md); border: 1px solid var(--border); }
.ntr-arg-list dt { color: var(--text-2); max-width:10em; overflow-wrap:anywhere; }
.ntr-arg-list dd { margin: 0; overflow-wrap: anywhere; max-height: 110px; overflow: auto; }
.ntr-decision-explain { padding: 8px 10px; border-radius: var(--r-md); background: var(--bg-elevated); border: 1px solid var(--border); font-size: 12.5px; line-height: 1.55; display: grid; gap: 5px; }
.ntr-decision-explain p { margin: 0; }
.ntr-explain-meta { display: flex; align-items: center; justify-content: space-between; gap: 8px; }
.ntr-explain-source { font-size: 11px; color: var(--text-3); padding: 1px 7px; border-radius: 999px; border: 1px solid var(--border); background: var(--bg-panel); }
.ntr-explain-source.is-model { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, transparent); background: color-mix(in srgb, var(--accent) 8%, transparent); }
.ntr-explain-stream { white-space: pre-wrap; }
.ntr-decision-foot { display: flex; align-items: center; justify-content: flex-end; gap: 6px; flex-wrap: wrap; }
.ntr-decision-actions { display: inline-flex; align-items: center; gap: 6px; margin-left: auto; }
</style>
