<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { NButton, NPopover, NTooltip } from "naive-ui";
import { api } from "../../../../client/src/api/client";
import {composerIcons as ICONS} from "./composerIcons";
import {useComposerLabels} from "./composerLabels";
import { unavailable } from "../../native/profile";
import { referenceLabel } from "../../native/references";
import NativeReferences from "./NativeReferences.vue";
import NativeUsageRing from "./NativeUsageRing.vue";
import { NativeQueue } from "../../native-stream/queue";
import {PendingDecision} from "../../native-stream/decisions";
import DraftPicture from "./DraftPicture.vue";
import BrowserRefPreviewModal from "./BrowserRefPreviewModal.vue";
import type { BrowserRefItem, BrowserRefKind } from "../../native/scope";
import NativeProfileNotice from "./NativeProfileNotice.vue";
import type { NativeHost } from "../../native/host";
import { ProjectPicker, projectName } from "../../native-desk/projects";
import Glyph from "../../design/atoms/Glyph.vue";
import TurnOptions from "./TurnOptions.vue";
import { useDraftViewport } from "../../native-stream/draftViewport";
import { useComposer } from "./useComposer";
import ComposerSend from "./ComposerSend.vue";
import ComposerAttach from "./ComposerAttach.vue";
import ComposerInput from "./ComposerInput.vue";
import ComposerPalette from "./ComposerPalette.vue";
import ComposerExtMenu from "./ComposerExtMenu.vue";
import VoiceInputControl from "./VoiceInputControl.vue";
import { useInlineVoiceDraft } from "./useInlineVoiceDraft";
import "./composer-parity.css";

const props = defineProps<{ host: NativeHost }>();
const picker=ref<InstanceType<typeof NativeReferences>>();
const {
  scope, c, sized, input, attach, key, drop, paste, updateText, palette, longPaste,
  dragOver, dragEnter, dragOverCard, dragLeave,
} = useComposer(props);
const { offer: offerTxt, notice: txtNotice, convert: convertTxt } = longPaste;
useDraftViewport(() => scope.route === "chat");

const { draft, stopping, busy, uploading, decisionPending, state, local, queue } = c;
const { bound, creating, reading, pending } = local;
const en = computed(() => scope.language === "en");
const pendingDecision=computed(()=>scope.route==="chat"&&scope.sessionId===c.model.value.sessionId
  ? c.model.value.approvals?.find(a=>a.sessionId===scope.sessionId):undefined);

const {txtStatus,attachCap,attachLabel,attachmentsAvailable,attachHint,modeItems}=useComposerLabels(scope,txtNotice,en);

const hasContent = computed(() => !!(draft.value.text.trim() || draft.value.attachments.length || draft.value.refs.length || draft.value.browserRefs?.length));
const browserRefs = computed(() => draft.value.browserRefs ?? []);
const previewBrowserRef = ref<BrowserRefItem | null>(null);
const BROWSER_REF_LABELS: Record<BrowserRefKind, [string, string]> = {
  element: ["元素标注", "Element"],
  screenshot: ["网页截图", "Screenshot"],
  page: ["网页分析", "Page"],
  diagnostic: ["页面诊断", "Diag"],
};
function browserRefLabel(kind: BrowserRefKind) {
  const pair = BROWSER_REF_LABELS[kind] ?? BROWSER_REF_LABELS.element;
  return en.value ? pair[1] : pair[0];
}
const {
  voicePreview,
  voiceStatus,
  voiceAnchor,
  trackCaret,
  onVoicePreview,
  commitVoice,
  applyVoiceRefine,
} = useInlineVoiceDraft({
  getText: () => draft.value.text,
  setText: (next) => updateText(next),
  getElement: () => input.value?.textareaElRef,
});
function removeBrowserRef(id: string) {
  if (previewBrowserRef.value?.id === id) previewBrowserRef.value = null;
  c.setDraft({ browserRefs: browserRefs.value.filter((item) => item.id !== id) });
}
const locked = computed(() =>
  busy.value || stopping.value || !!state.approvals?.length
);

const currentSession = computed(() => scope.sessions.find((s) => s.id === scope.sessionId));
const workflowActive = computed(() => !!currentSession.value?.workflow_running);
const effectiveRunning = computed(() => state.running || workflowActive.value);

// 单一固定槽位发送 / 排队 / 停止按钮，对齐旧版 resolveSendButtonState。
const sendState = computed<"send" | "queue" | "stop">(() => {
  if (!effectiveRunning.value) return "send";
  return hasContent.value ? "queue" : "stop";
});
const isImmediateQueue = computed(() => queue.label.value === (en.value ? "Send now" : "立即补充"));
const placeholder=computed(()=>{
  if(effectiveRunning.value&&!local.managed){
    if(workflowActive.value&&!state.running)return en.value?"Workflow running: send follow-up or click stop":"工作流执行中，可随时输入补充或点击停止";
    if(isImmediateQueue.value)return en.value?"Task running: Enter to send now · Alt+Enter to queue":"任务运行中，Enter 直接发送 · Alt+Enter 排队入列";
    return en.value?"Task running: Enter to queue · Alt+Enter to send now":"任务运行中，Enter 排队入列 · Alt+Enter 直接发送";
  }
  if(scope.sessionId)return en.value?"Ask follow-up questions or changes":"提出后续修改要求";
  return en.value?"Ask ChatCoder, use @ for context, / for commands or skills":"向 ChatCoder 提问，使用 @ 添加上下文，使用 / 选择命令或能力";
});
const sendBusy = computed(() =>
  sendState.value === "stop"
    ? stopping.value
    : sendState.value === "queue"
      ? queue.delivering.value
      : busy.value || queue.delivering.value
);
const sendDisabled = computed(() => {
  if (sendState.value === "stop") return (!state.runId && !workflowActive.value) || stopping.value;
  if (sendState.value === "queue") return queue.locked();
  return queue.delivering.value || decisionPending.value || uploading.value || !hasContent.value;
});
const sendTip = computed(() => {
  if (sendState.value === "stop") {
    return en.value ? "Stop generation" : "停止：中断当前生成";
  }
  if (busy.value || queue.delivering.value) {
    return en.value ? "Submitting message…" : "正在提交消息…";
  }
  if (uploading.value) {
    return en.value ? "Uploading attachments, please wait…" : "附件上传中，请稍候…";
  }
  if (sendState.value === "queue") {
    return isImmediateQueue.value
      ? (en.value ? "Send now (Enter) · Queue (Alt+Enter)" : "直接补充（Enter）· 排队入列（Alt+Enter）")
      : (en.value ? "Queue (Enter) · Send now (Alt+Enter)" : "排队入列（Enter）· 直接补充（Alt+Enter）");
  }
  return en.value ? "Send (Enter)" : "发送（Enter）";
});
function onPrimaryAction() {
  if (sendState.value === "stop") {
    if (state.runId) void c.stop();
    else if (scope.sessionId) void api.stopSession(scope.sessionId).catch(() => {});
  } else queue.submit();
}

const hint = computed(() => {
  const b = bound.value;
  if (b.state === "revoking") return en.value ? "Revoking local model access." : "正在撤销本机模型权限。";
  if (b.state !== "ready") return en.value ? "No local model is available or authorized." : "本机模型不可用或尚未授权。";
  if (scope.sessionId !== b.sessionId || scope.projectId !== b.projectId) {
    return en.value ? "Open the authorized conversation." : "请打开获得授权的新会话。";
  }
  return en.value ? "Only the first plain text message will be sent." : "已授权本机模型，仅发送新会话的首条纯文本。";
});

// 工作区只读绑定信息（会话开始后锁定所属项目，禁止借外观入口切换项目）。
const activeSession = computed(() => scope.sessions.find((s) => s.id === scope.sessionId) ?? null);
const boundProject = computed(() => {
  const pid = activeSession.value?.project_id ?? scope.projectId;
  return scope.projects.find((p) => p.id === pid) ?? null;
});
const boundBranch = computed(() => (boundProject.value?.is_worktree ? boundProject.value.worktree_branch ?? null : null));
const lockedWorkspaceTip = computed(() => {
  const lockNote = en.value ? "The workspace can’t be changed after a session starts." : "会话已开始，工作区不可更换";
  if (!boundProject.value) return lockNote;
  return [projectName(boundProject.value), boundProject.value.path, boundBranch.value, lockNote].filter(Boolean).join("\n");
});
const toolNotice = computed(() => {
  if (!scope.profile || !["agent","readonly"].includes(c.options.current.value.mode)) return "";
  const model = scope.models.find(m=>m.id === scope.modelId);
  if (model?.api_format === "ta3" && !model.desktop_agent_tools)
    return "当前后端未启用 Ta+3 项目工具，仅可进行文本对话。";
  if (model?.api_format === "kiro" || model?.api_format === "trae")
    return "当前模型通道暂不支持项目工具，请选择支持工具调用的模型。";
  return "";
});
// plan-r0108-2：正式发布版首页不展示预览期「独立工作区」胶囊，仅在模型真正不可用时提示。
const showProfileNotice = computed(() =>
  !local.managed && !!scope.profile && ((!scope.profile.release && scope.route === "home") || !!unavailable(scope, scope.modelId))
);

// 圆形「+」统一入口（执行模式 / 目标 / 拓展），保留 TurnOptions 既有权限与审批流。
const plusOpen = ref(false);
const plusBtnRef = ref<HTMLButtonElement | null>(null);
const plusMenuRef = ref<HTMLElement | null>(null);
const currentMode = computed(() => c.options.current.value.mode);
const modeGuardReason = computed(() => {
  if (activeSession.value?.status === "archived") return en.value ? "Archived conversations are read-only." : "已归档会话仅可查看，不可切换模式。";
  if (locked.value || c.options.saving.value) return en.value ? "Mode changes are disabled right now." : "当前状态暂不可切换执行模式。";
  return "";
});
const canOpenGoal = computed(() => (scope.route === "home" || scope.route === "chat" && scope.sessionId !== null) && typeof scope.openGoal === "function");
type ExtKind = "plugin" | "skill" | "connector";
type ExtChoice = { key: string; name: string; desc: string };
const extEntries = computed(() => [
  { key: "plugin" as const, icon: ICONS.plugin, label: en.value ? "Plugins" : "插件", desc: en.value ? "Manage plugins and extensions" : "管理插件与拓展" },
  { key: "skill" as const, icon: ICONS.skill, label: en.value ? "Skills" : "技能", desc: en.value ? "Insert an installed skill" : "插入已安装的技能" },
  { key: "connector" as const, icon: ICONS.connector, label: en.value ? "Connectors" : "连接器", desc: en.value ? "Insert an MCP connector" : "插入 MCP 连接器" },
]);
const extOpen = ref<ExtKind | null>(null);
const extQuery = ref("");
const extLoading = ref(false);
const extLoaded = ref(false);
const extItems = ref<Record<ExtKind, ExtChoice[]>>({ plugin: [], skill: [], connector: [] });
let extOpenTimer: number | null = null;
let extCloseTimer: number | null = null;
let extAbort: AbortController | null = null;

function clearExtensionTimers() {
  if (extOpenTimer !== null) { window.clearTimeout(extOpenTimer); extOpenTimer = null; }
  if (extCloseTimer !== null) { window.clearTimeout(extCloseTimer); extCloseTimer = null; }
}
async function loadExtensions() {
  if (extLoaded.value || extLoading.value) return;
  extLoading.value = true;
  extAbort?.abort();
  const ac = new AbortController();
  extAbort = ac;
  try {
    const [plugins, skills, connectors] = await Promise.allSettled([
      api.pluginMenu(ac.signal),
      api.skillInventory(ac.signal),
      api.serverInventory(ac.signal),
    ]);
    if (ac.signal.aborted) return;
    const pluginRows = plugins.status === "fulfilled" && Array.isArray(plugins.value) ? plugins.value : [];
    const skillRows = skills.status === "fulfilled" && Array.isArray(skills.value) ? skills.value : [];
    const connectorRows = connectors.status === "fulfilled" && Array.isArray(connectors.value) ? connectors.value : [];
    extItems.value = {
      plugin: pluginRows.map((item: any) => ({
        key: String(item.name || ""),
        name: String(item.displayName || item.name || ""),
        desc: String(item.descriptionZh || item.description || ""),
      })).filter(item => item.key && item.name),
      skill: skillRows.filter((item: any) => item.is_active !== false && item.auto_load !== false).map((item: any) => ({
        key: String(item.name || item.id || ""),
        name: String(item.display_name || item.name || ""),
        desc: String(item.description || ""),
      })).filter(item => item.key && item.name),
      connector: connectorRows.filter((item: any) => item.is_active !== false).map((item: any) => ({
        key: String(item.name || item.id || ""),
        name: String(item.display_name || item.name || ""),
        desc: String(item.description || item.transport || ""),
      })).filter(item => item.key && item.name),
    };
    extLoaded.value = true;
  } catch {
    // 菜单不得因某一类拓展服务不可用而阻塞输入框。空列表会保留真实的“暂无可用项”状态。
  } finally {
    if (!ac.signal.aborted) extLoading.value = false;
  }
}
function filteredExtItems(kind: ExtKind | null) {
  if (!kind) return [];
  const query = extQuery.value.trim().toLocaleLowerCase();
  const rows = extItems.value[kind];
  return query ? rows.filter(item => `${item.name} ${item.key} ${item.desc}`.toLocaleLowerCase().includes(query)) : rows;
}
function hoverExtension(kind: ExtKind) {
  clearExtensionTimers();
  void loadExtensions();
  if (extOpen.value === kind) return;
  extOpenTimer = window.setTimeout(() => {
    extOpenTimer = null;
    extOpen.value = kind;
    extQuery.value = "";
  }, 120);
}
function leaveExtension() {
  if (extOpenTimer !== null) { window.clearTimeout(extOpenTimer); extOpenTimer = null; }
  if (extCloseTimer !== null) window.clearTimeout(extCloseTimer);
  extCloseTimer = window.setTimeout(() => {
    extCloseTimer = null;
    extOpen.value = null;
  }, 220);
}
function toggleExtension(kind: ExtKind) {
  clearExtensionTimers();
  void loadExtensions();
  if (extOpen.value === kind) extOpen.value = null;
  else { extOpen.value = kind; extQuery.value = ""; }
}
function enterExtensionPanel() { clearExtensionTimers(); }
const extRowEls = new Map<ExtKind, HTMLElement>();
function setExtRowEl(kind: ExtKind, el: unknown) {
  if (el instanceof HTMLElement) extRowEls.set(kind, el);
  else extRowEls.delete(kind);
}
const activeExtEntry = computed(() => extEntries.value.find((item) => item.key === extOpen.value) ?? null);
const activeExtAnchor = computed(() => (extOpen.value ? extRowEls.get(extOpen.value) ?? null : null));
function onExtClose(byEscape: boolean) {
  const prev = extOpen.value;
  clearExtensionTimers();
  extOpen.value = null;
  extQuery.value = "";
  if (byEscape && prev) {
    void nextTick(() => {
      extRowEls.get(prev)?.querySelector<HTMLElement>("button")?.focus({ preventScroll: true });
    });
  }
}
function pickExtension(kind: ExtKind, item: ExtChoice) {
  const refKind = kind === "connector" ? "mcp" : kind;
  const added = scope.addReference?.({ kind: refKind, value: item.key, label: item.name });
  if (added) closePlus(false);
}

function closePlus(restoreFocus = false) {
  plusOpen.value = false;
  clearExtensionTimers();
  extOpen.value = null;
  extQuery.value = "";
  if (restoreFocus) {
    void nextTick(() => {
      if (plusBtnRef.value?.isConnected) plusBtnRef.value.focus({ preventScroll: true });
    });
  }
}
function togglePlus() {
  if (!plusOpen.value && c.options.opened.value) c.options.close(false);
  plusOpen.value = !plusOpen.value;
  if (plusOpen.value) {
    void nextTick(() => {
      const target = plusMenuRef.value?.querySelector<HTMLElement>('[aria-checked="true"]:enabled')
        ?? plusMenuRef.value?.querySelector<HTMLElement>("button:enabled");
      target?.focus({ preventScroll: true });
    });
  }
}
function onPlusOutside(e: MouseEvent) {
  if (e.target instanceof Node && plusBtnRef.value?.contains(e.target)) return;
  if (e.target instanceof Element && e.target.closest(".cc-mode-chip")) return;
  if (e.target instanceof Element && e.target.closest(".cc-ext-pop-card")) return;
  closePlus(false);
}
function onPlusKeydown(e: KeyboardEvent) {
  if (e.isComposing || e.keyCode === 229) return;
  if (e.key === "Escape") {
    e.preventDefault();
    e.stopPropagation();
    closePlus(true);
    return;
  }
  if (e.key === "Tab") {
    closePlus(false);
    return;
  }
  if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(e.key) || e.altKey || e.metaKey || e.ctrlKey) return;
  const rows = Array.from(plusMenuRef.value?.querySelectorAll<HTMLElement>("button:enabled") ?? []);
  if (!rows.length) return;
  e.preventDefault();
  e.stopPropagation();
  const idx = rows.indexOf(document.activeElement as HTMLElement);
  const next = e.key === "Home"
    ? 0
    : e.key === "End"
      ? rows.length - 1
      : idx < 0
        ? (e.key === "ArrowDown" ? 0 : rows.length - 1)
        : (idx + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
  rows[next].focus({ preventScroll: true });
}
async function pickOrdinary(mode: "agent" | "plan" | "readonly") {
  if (modeGuardReason.value) return;
  closePlus(true);
  await c.options.setOrdinaryMode(mode);
}
function pickWorkflow() {
  if (c.options.saving.value) return;
  closePlus(false);
  void c.options.workflow();
}
function pickGoal() {
  if (!canOpenGoal.value) return;
  closePlus(false);
  scope.openGoal?.(scope.sessionId ?? -1, plusBtnRef.value);
}
function openExtensions() {
  closePlus(false);
  scope.openSettings("extensions");
}
function openMarket() {
  closePlus(false);
  scope.navigate("market");
}

watch(plusOpen, (shown) => {
  if (shown) document.addEventListener("keydown", onPlusKeydown, true);
  else document.removeEventListener("keydown", onPlusKeydown, true);
}, { flush: "sync" });
watch(() => [scope.route, scope.sessionId, scope.projectId, c.options.opened.value], () => {
  if (plusOpen.value) closePlus(false);
}, { flush: "sync" });
onBeforeUnmount(() => {
  document.removeEventListener("keydown", onPlusKeydown, true);
  clearExtensionTimers();
  extAbort?.abort();
});

function remove(i: number, kind: "refs" | "attachments") {
  c.setDraft({ [kind]: draft.value[kind].filter((_, index) => index !== i) });
}
</script>

<template>
  <div class="writing-surface">
    <!-- 排队抽屉移出输入卡外上方，复刻旧版 QueueTray -->
    <NativeQueue v-if="!local.managed" :queue="queue" />
    <PendingDecision v-if="pendingDecision" :key="pendingDecision.sessionId+':'+pendingDecision.id"
      :model="c.model.value" :request="pendingDecision"/>
    <section v-show="!pendingDecision" :inert="!!pendingDecision"
      class="native-composer composer-main"
      :class="{ 'is-drag-over': dragOver }"
      @dragenter="dragEnter"
      @dragover="dragOverCard"
      @dragleave="dragLeave"
      @drop="drop"
    >
      <ComposerPalette :model="palette" />
      <NativeReferences ref="picker" :scope="scope" :conversation="c" :field="input?.textareaElRef" :write="updateText" @open="palette.close"/>
      <div v-if="dragOver && !local.managed" class="composer-drop-hint" role="status">
        <Glyph :path="ICONS.paperClip" :size="15" />
        <span>{{ en ? "Drop files to attach" : "松开以添加附件" }}</span>
      </div>
      <div ref="draftStack" class="input-stack">
        <div class="draft-context">
          <div v-if="browserRefs.length" class="composer-browser-refs">
            <div
              v-for="bref in browserRefs"
              :key="bref.id"
              class="composer-browser-ref-card"
              :class="'kind-' + bref.kind"
              role="button"
              tabindex="0"
              :aria-label="(en ? 'Preview browser annotation ' : '预览网页标注 ') + (bref.pageTitle || bref.url)"
              @click="previewBrowserRef = bref"
              @keydown.enter.prevent="previewBrowserRef = bref"
              @keydown.space.prevent="previewBrowserRef = bref"
            >
              <img v-if="bref.thumbUrl" :src="bref.thumbUrl" :alt="bref.pageTitle" class="composer-ref-chip-thumb" />
              <Glyph v-else :path="ICONS.file" :size="13" />
              <span class="composer-browser-ref-kind">{{ browserRefLabel(bref.kind) }}</span>
              <span class="composer-browser-ref-title">{{ bref.pageTitle || bref.url }}</span>
              <span v-if="bref.note" class="composer-browser-ref-note">· {{ bref.note }}</span>
              <button
                type="button"
                class="composer-chip-remove"
                :aria-label="(en ? 'Remove browser annotation ' : '移除网页标注 ') + (bref.pageTitle || bref.url)"
                @click.stop="removeBrowserRef(bref.id)"
              >
                <Glyph :path="ICONS.close" :size="10" />
              </button>
            </div>
          </div>
          <div v-if="draft.attachments.length" class="composer-attachments">
            <span
              v-for="(f, i) in draft.attachments"
              :key="'file' + i"
              class="composer-attach-chip"
            >
              <span class="attach-chip-name">
                <DraftPicture v-if="f.type==='image'" :item="f" :label="String(f.name || f.filename || (en ? 'Attachment ' : '附件 ') + (i + 1))"/>
                <template v-else>
                  <Glyph :path="ICONS.file" :size="12" />
                  <span>{{ String(f.name || f.filename || (en ? 'Attachment ' : '附件 ') + (i + 1)) }}</span>
                </template>
              </span>
              <button
                type="button"
                class="composer-chip-remove"
                :aria-label="(en ? 'Remove attachment ' : '移除附件 ') + String(f.name || f.filename || i + 1)"
                @click="remove(i, 'attachments')"
              >
                <Glyph :path="ICONS.close" :size="10" />
              </button>
            </span>
          </div>
          <div v-if="draft.refs.length" class="composer-refs">
            <span
              v-for="(f, i) in draft.refs"
              :key="'ref' + i"
              class="composer-ref-chip"
              :class="'composer-ref-' + f.kind"
            >
              <Glyph :path="f.kind==='session'?ICONS.session:f.kind==='skill'?ICONS.skill:
                f.kind==='mcp'?ICONS.connector:f.kind==='plugin'?ICONS.plugin:f.kind==='dir'?ICONS.folder:ICONS.file" :size="12"/>
              <NTooltip :delay="440"><template #trigger><span class="composer-ref-name">{{ referenceLabel(f) }}</span></template>{{ referenceLabel(f) }}</NTooltip>
              <button
                type="button"
                class="composer-chip-remove"
                :aria-label="(en ? 'Remove reference ' : '移除引用 ') + referenceLabel(f)"
                @click="remove(i, 'refs')"
              >
                <Glyph :path="ICONS.close" :size="10" />
              </button>
            </span>
          </div>
          <small v-if="draft.refs.some(r=>r.kind==='session')" class="composer-inline-note">
            {{ en ? "Recent excerpts will be shared with the selected model." : "发送时会将引用会话的最近对话节选提供给当前模型。" }}
          </small>
          <small v-else-if="draft.refs.length && currentMode==='chat'" class="composer-inline-note">当前对话模式仅提供文件路径，无法调用文件工具。</small>
          <small v-if="draft.attachments.length && (attachCap === 'unknown' || !attachmentsAvailable)" class="composer-inline-note is-warn">
            {{ attachCap === "unknown"
              ? (en ? "Workspace attachment capability is unconfirmed. Remove attachments or wait before sending." : "当前工作区附件能力尚未确认或握手失败，请移除附件后再发送。")
              : (en ? "Attachments are disabled in this workspace. Remove these attachments before sending." : "当前工作区未启用文本附件，请移除草稿附件后再发送。") }}
          </small>
        </div>
        <ComposerInput
          ref="input"
          :value="draft.text"
          :sized="sized"
          :en="en"
          :voice-preview="voicePreview"
          :voice-status="voiceStatus"
          :voice-anchor="voiceAnchor"
          :input-props="{
            'aria-label': en ? 'Message' : '输入消息',
            onKeyup: palette.track,
            onClick: palette.track,
            onInput: palette.track,
            onPaste: paste,
            'aria-controls': palette.visible.value ? palette.id : undefined,
            'aria-activedescendant': palette.visible.value ? palette.id + '-' + palette.index.value : undefined,
          }"
          :placeholder="placeholder"
          @update:value="updateText"
          @keydown="key"
          @caret="trackCaret"
        />
      </div>
      <div v-if="offerTxt || txtStatus" class="composer-txt-option">
        <button
          v-if="offerTxt"
          type="button"
          data-composer-long-paste="txt"
          :disabled="uploading"
          @click="convertTxt"
        >
          {{ en ? "Stage as TXT attachment" : "转为本地 TXT 附件" }}
        </button>
        <small v-if="offerTxt" class="composer-inline-note">{{ en ? "Local only until you send." : "只在本地暂存，不会发送。" }}</small>
        <small v-if="txtStatus" class="composer-inline-note" role="status">{{ txtStatus }}</small>
      </div>
      <div
        class="composer-toolbar cc-toolbar native-compose-tools"
        :data-mode="currentMode"
      >
        <template v-if="local.managed">
          <span class="cc-toolbar-spacer" aria-hidden="true"></span>
          <span class="cc-send-slot">
            <NTooltip placement="top" :keep-alive-on-hover="false">
              <template #trigger>
                <button
                  type="button"
                  class="cc-send is-send"
                  :aria-label="en ? 'Send first local message' : '发送首条本机消息'"
                  :disabled="!local.maySend() || !draft.text.trim() || creating"
                  @click="local.send()"
                >
                  <span v-if="creating" class="cc-btn-spinner" aria-hidden="true"></span>
                  <span v-else class="ic-morph ic-sendstop" data-mode="send" style="width:16px;height:16px" aria-hidden="true">
                    <svg class="ic-ss-send" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round">
                      <path d="M12 18.5V6.5" />
                      <path d="M6.5 11.5 12 6l5.5 5.5" />
                    </svg>
                  </span>
                </button>
              </template>
              {{ en ? "Send first local message" : "发送首条本机消息" }}
            </NTooltip>
          </span>
        </template>
        <template v-else>
          <!-- 左组顺序：圆形「+」 → 独立回形针附件 → 模式胶囊 → 权限锁 → 独立「@」 -->
          <NPopover
            :show="plusOpen"
            trigger="manual"
            placement="top-start"
            :style="{padding:0,background:'transparent',boxShadow:'none'}"
            :show-arrow="false"
            raw
            :on-clickoutside="onPlusOutside"
          >
            <template #trigger>
              <span class="cc-plus-slot">
                <NTooltip placement="top" :disabled="plusOpen" :keep-alive-on-hover="false">
                  <template #trigger>
                    <button
                      ref="plusBtnRef"
                      type="button"
                      class="cc-plus"
                      :class="{ 'is-open': plusOpen }"
                      aria-haspopup="menu"
                      :aria-expanded="plusOpen"
                      :aria-label="en ? 'Modes, goal and extensions' : '模式、目标与拓展'"
                      @click="togglePlus"
                    >
                      <svg
                        class="ic ic-plusx"
                        :data-open="plusOpen"
                        width="16"
                        height="16"
                        viewBox="0 0 24 24"
                        fill="none"
                        stroke="currentColor"
                        stroke-width="1.9"
                        stroke-linecap="round"
                        aria-hidden="true"
                      >
                        <path d="M12 5.5v13M5.5 12h13" />
                      </svg>
                    </button>
                  </template>
                  {{ en ? "Modes, goal and extensions" : "模式、目标与拓展" }}
                </NTooltip>
              </span>
            </template>
            <div
              ref="plusMenuRef"
              class="cc-plus-pop-card"
              role="menu"
              :aria-label="en ? 'Composer options' : '输入选项'"
            >
              <div class="pop-label">{{ en ? "Execution mode" : "执行模式" }}</div>
              <template v-for="item in modeItems" :key="item.key">
              <button
                type="button"
                role="menuitemradio"
                :aria-checked="currentMode === item.key"
                class="pop-item cc-mode-item"
                :class="{ 'is-selected': currentMode === item.key }"
                :disabled="!!modeGuardReason"
                @click="pickOrdinary(item.key)"
              >
                <span class="pop-item-icon"><Glyph :path="item.icon" :size="16" /></span>
                <span class="pop-item-main">
                  <span class="pop-item-title">{{ item.label }}</span>
                  <span class="pop-item-desc">{{ item.desc }}</span>
                </span>
                <span class="pop-item-end">
                  <kbd v-if="item.kbd && currentMode !== item.key" class="pop-kbd">{{ item.kbd }}</kbd>
                  <span v-if="currentMode === item.key" class="pop-item-check">
                    <Glyph :path="ICONS.check" :size="14" />
                  </span>
                </span>
              </button>
              <button v-if="item.key === 'agent'"
                type="button"
                role="menuitem"
                class="pop-item cc-mode-item"
                :class="{'is-selected':currentMode==='workflow'}"
                :disabled="!!modeGuardReason"
                @click="pickWorkflow"
              >
                <span class="pop-item-icon"><Glyph :path="ICONS.workflow" :size="16" /></span>
                <span class="pop-item-main">
                  <span class="pop-item-title">{{ en ? "Workflow" : "工作流" }}</span>
                  <span class="pop-item-desc">{{ en ? "Plan steps for review" : "拆解任务，确认后分步执行" }}</span>
                </span>
                <span class="pop-item-end"><Glyph v-if="currentMode==='workflow'" :path="ICONS.check" :size="14" /></span>
              </button>
              </template>
              <button
                type="button"
                role="menuitem"
                class="pop-item cc-mode-item"
                :disabled="!canOpenGoal"
                @click="pickGoal"
              >
                <span class="pop-item-icon"><Glyph :path="ICONS.goal" :size="16" /></span>
                <span class="pop-item-main">
                  <span class="pop-item-title">{{ en ? "Goal" : "目标" }}</span>
                  <span class="pop-item-desc">
                    {{ canOpenGoal
                      ? (scope.route==="home" && scope.homeGoal?.project===scope.projectId ? scope.homeGoal.text : en ? "Record a goal for this conversation" : "记录当前任务目标")
                      : (en ? "Start a conversation to set a goal" : "开始会话后可设置目标") }}
                  </span>
                </span>
                <span class="pop-item-end"><Glyph :path="ICONS.chevronRight" :size="14" /></span>
              </button>
              <div v-if="modeGuardReason" class="cc-plus-guard">{{ modeGuardReason }}</div>
              <div class="pop-sep" role="separator"></div>
              <div class="pop-label">{{ en ? "Extensions" : "拓展" }}</div>
              <div
                v-for="ext in extEntries"
                :key="ext.key"
                :ref="el => setExtRowEl(ext.key, el)"
                class="cc-ext-row-wrap"
                :class="{ 'is-open': plusOpen && extOpen === ext.key }"
                @mouseenter="hoverExtension(ext.key)"
                @mouseleave="leaveExtension"
              >
                <button
                  type="button"
                  role="menuitem"
                  class="pop-item cc-ext-row"
                  :aria-expanded="plusOpen && extOpen === ext.key"
                  @click="toggleExtension(ext.key)"
                  @keydown.right.prevent="toggleExtension(ext.key)"
                >
                  <span class="pop-item-icon"><Glyph :path="ext.icon" :size="15" /></span>
                  <span class="pop-item-main">
                    <span class="pop-item-title">{{ ext.label }}</span>
                    <span class="pop-item-desc">{{ ext.desc }}</span>
                  </span>
                  <span class="pop-item-end"><Glyph :path="ICONS.chevronRight" :size="14" /></span>
                </button>
              </div>
            </div>
          </NPopover>
          <ComposerExtMenu
            :open="!!(plusOpen && activeExtEntry)"
            :anchor="activeExtAnchor"
            :edge="plusMenuRef"
            :label="activeExtEntry?.label ?? ''"
            :loading="extLoading"
            :query="extQuery"
            :items="filteredExtItems(extOpen)"
            :en="en"
            @update:query="extQuery = $event"
            @pick="item => { if (extOpen) pickExtension(extOpen, item); }"
            @manage="openExtensions"
            @market="openMarket"
            @close="onExtClose"
            @mouseenter="enterExtensionPanel"
            @mouseleave="leaveExtension"
          />

          <span ref="attachmentHost" hidden></span>
          <ComposerAttach :label="attachLabel" :hint="attachHint" :disabled="!attachmentsAvailable||uploading" :busy="uploading" @activate="attach"/>

          <!-- 原样渲染 TurnOptions（保留 props/events 契约，fe-modelpicker 独占） -->
          <TurnOptions :model="c.options" :disabled="locked" :mode-menu="togglePlus" :mode-open="plusOpen" with-model />
          <NTooltip placement="top" :keep-alive-on-hover="false">
            <template #trigger><NButton quaternary size="small" style="order:5" :aria-label="en?'Reference file or conversation':'引用文件或会话'" :aria-expanded="picker?.visible" @click="picker?.insert()">@</NButton></template>
            {{ en ? "Reference file or conversation (@)" : "引用文件或会话（输入 @）" }}
          </NTooltip>

          <span class="cc-toolbar-spacer" aria-hidden="true"></span>

          <NativeUsageRing
            v-if="scope.route === 'chat' && scope.sessionId !== null"
            :session-id="scope.sessionId" :scope="scope" :turn-id="state.runId"
            :model-id="scope.modelId"
            :running="effectiveRunning"
            :en="en"
          />

          <VoiceInputControl :disabled="busy || uploading" :en="en" :session-id="scope.sessionId" @preview="onVoicePreview" @transcript="commitVoice" @refined="applyVoiceRefine" @error="scope.notify"/>
          <ComposerSend :mode="sendState" :label="sendTip" :busy="sendBusy" :disabled="sendDisabled" @activate="onPrimaryAction"/>
        </template>
      </div>
    </section>

    <!-- 输入卡下方：左工作区 chip（首页可选 / 会话中锁定只读展示绑定项目），右非阻塞诊断徽标 -->
    <div class="cc-under">
      <div class="cc-under-left">
        <ProjectPicker v-if="scope.route === 'home'" :scope="scope" />
        <NTooltip v-else-if="scope.route === 'chat'" placement="top" :keep-alive-on-hover="false">
          <template #trigger>
            <span class="cc-ws is-locked" tabindex="0" :aria-label="lockedWorkspaceTip">
              <Glyph :path="ICONS.folder" :size="14" />
              <span class="cc-ws-name">{{ boundProject ? projectName(boundProject) : (en ? "Unknown project" : "未知项目") }}</span>
              <span v-if="boundBranch" class="cc-ws-branch">
                <Glyph :path="ICONS.branch" :size="12" />{{ boundBranch }}
              </span>
            </span>
          </template>
          <span style="white-space:pre-line">{{ lockedWorkspaceTip }}</span>
        </NTooltip>
      </div>
      <div class="cc-under-right">
        <div
          v-if="local.managed"
          :data-local-model-state="bound.state"
          role="status"
          class="native-local-bar"
        >
          <span>{{ hint }}</span>
          <span v-if="local.currentNotice()">{{ local.currentNotice() }}</span>
          <NButton quaternary size="tiny" @click="scope.openSettings('models')">
            {{ en ? "Local model settings" : "本机模型设置" }}
          </NButton>
          <NButton quaternary size="tiny" @click="local.refresh()">
            {{ en ? "Refresh authorization" : "刷新授权" }}
          </NButton>
          <NButton
            v-if="pending"
            quaternary
            size="tiny"
            :loading="reading"
            @click="local.reconcile(true)"
          >
            {{ en ? "Check submission" : "核对发送状态" }}
          </NButton>
        </div>
        <small v-else-if="toolNotice" role="status" class="composer-inline-note">{{ toolNotice }}</small>
        <NativeProfileNotice v-else-if="showProfileNotice" :scope="scope" />
      </div>
    </div>
    <BrowserRefPreviewModal :item="previewBrowserRef" :en="en" @close="previewBrowserRef = null" />
  </div>
</template>
