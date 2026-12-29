<script setup lang="ts">
import NativeReferences from "../session/NativeReferences.vue";
import DadaMascot from "../../design/DadaMascot.vue";
/** 右栏全屏主对话小窗（W09）：三态停靠/浮窗/常驻，严格复用主会话发送、排队、停止与附件授权，不开旁路通道。 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { NButton, NSpin, NTag, NTooltip } from "naive-ui";
import { resolveFileUrl } from "../../../../client/src/api/client";
import { dragMini } from "../../core/miniDrag";
import { miniHistory, type MiniItem } from "../../core/miniHistory";
import {
  MINI_EDGE, MINI_MAX_ITEMS, MINI_PILL_ANCHOR_KEY, MINI_WIN_ANCHOR_KEY,
  clampMiniAnchor, countLiveTools, isMiniImage, loadMiniAnchor, loadMiniState,
  miniAttachmentsOf, miniTextOf, safeMediaUrl, saveMiniAnchor, saveMiniState, toolActionLabel,
  type MiniAnchor, type MiniAttachment, type MiniState,
} from "../../core/miniChat";
import { minimalMotion } from "../../core/motion";
import Glyph from "../../design/atoms/Glyph.vue";
import { openLightbox } from "../../design/lightboxStore";
import type { NativeHost } from "../../native/host";
import { attachmentCapability } from "../../native/profile";
import { referenceLabel } from "../../native/references";
import { attachmentTypes } from "../../native/textFiles";
import { Markup } from "../../native-stream/markup";
import "./miniChat.css";

const props = defineProps<{ host: NativeHost }>();
const { scope, conversation: c } = props.host;
const en = computed(() => scope.language === "en");

const state = ref<MiniState>(loadMiniState());
const open = computed(() => state.value !== "hidden");
function setMini(next: MiniState) {
  if (state.value === next) return;
  state.value = next;
  saveMiniState(next);
}

const initialWin = loadMiniAnchor(MINI_WIN_ANCHOR_KEY, window.innerWidth, window.innerHeight);
const initialPill = loadMiniAnchor(MINI_PILL_ANCHOR_KEY, window.innerWidth, window.innerHeight);
const winAnchor = ref<MiniAnchor>(initialWin.anchor);
const pillAnchor = ref<MiniAnchor>(initialPill.anchor);
const docked = ref(!initialPill.custom);
const dockTarget = shallowRef<HTMLElement | null>(null);

const winEl = ref<HTMLElement | null>(null);
const pillEl = ref<HTMLElement | null>(null);
const bodyEl = ref<HTMLElement | null>(null);
const flowEl = ref<HTMLElement | null>(null);
const inputEl = ref<HTMLTextAreaElement | null>(null);
const formEl = ref<HTMLFormElement | null>(null);
const attachHost = ref<HTMLElement | null>(null);

const previewImage = shallowRef<{ url: string; title: string } | null>(null);
const following = ref(true);
const unseen = ref(false);
let moveFocus: "entry" | "box" | null = null;
let programmaticScroll = false;

// 按钮提示（hover 与键盘 focus-visible 统一走手册态，支持按 Esc 先收提示不误收浮窗）。
type TipKey = "entry" | "pin" | "collapse" | "attach";
const activeTip = ref<TipKey | null>(null);
let tipTimer = 0;
let suppressNextFocusTip = false;
function clearTip() {
  window.clearTimeout(tipTimer);
  tipTimer = 0;
  activeTip.value = null;
}
function scheduleTip(key: TipKey, immediate = false) {
  window.clearTimeout(tipTimer);
  if (immediate) { activeTip.value = key; return; }
  tipTimer = window.setTimeout(() => { tipTimer = 0; activeTip.value = key; }, 280);
}
function onTipFocus(key: TipKey, e: FocusEvent) {
  if (suppressNextFocusTip) { suppressNextFocusTip = false; return; }
  const el = e.target instanceof HTMLElement ? e.target : e.currentTarget;
  if (el instanceof HTMLElement && el.matches(":focus-visible")) scheduleTip(key, true);
}
function onTipKeydown(key: TipKey, e: KeyboardEvent) {
  if (e.key !== "Escape" || e.isComposing || e.keyCode === 229) return;
  if (activeTip.value === key) {
    e.preventDefault();
    e.stopPropagation();
    clearTip();
  }
}

function titlebarClearance(): number {
  const raw = getComputedStyle(document.documentElement).getPropertyValue("--titlebar-h");
  const parsed = Number.parseFloat(raw);
  return (Number.isFinite(parsed) && parsed > 0 ? parsed : 40) + MINI_EDGE;
}

// 拖拽事务：只操作内联坐标，仅在对应 pointerup 提交锚点；取消时焦点与选区保持原位。
let activeDrag: ReturnType<typeof dragMini> | null = null;
let justDragged = false;
function startDrag(kind: "win" | "pill", e: PointerEvent) {
  const el = kind === "win" ? winEl.value : pillEl.value;
  const handle = e.currentTarget;
  if (!el || e.button !== 0 || !e.isPrimary || activeDrag || !(handle instanceof HTMLElement)) return;
  const hit = (e.target as Element | null)?.closest("button, input, textarea, select, a, [data-no-drag]");
  if (hit && hit !== el) return;
  clearTip();
  // 标题栏拖动不能先把焦点从输入框抢走，否则按 Esc 取消拖动后选区还在却不能继续输入。
  if (el !== handle && el.contains(document.activeElement)) e.preventDefault();
  justDragged = false;
  activeDrag = dragMini(el, handle, e, (suppressClick, rect) => {
    activeDrag = null;
    justDragged = suppressClick;
    if (!rect) return;
    const next = clampMiniAnchor(
      { right: window.innerWidth - rect.right, bottom: window.innerHeight - rect.bottom },
      window.innerWidth, window.innerHeight, rect.width, rect.height, titlebarClearance(),
    );
    if (kind === "win") {
      winAnchor.value = next;
      saveMiniAnchor(MINI_WIN_ANCHOR_KEY, next);
    } else {
      docked.value = false;
      pillAnchor.value = next;
      saveMiniAnchor(MINI_PILL_ANCHOR_KEY, next);
    }
  });
}
function moveDrag(e: PointerEvent) { activeDrag?.move(e); }
function endDrag(e: PointerEvent) { activeDrag?.up(e); }

function openFromPill(detail: number) {
  clearTip();
  if (justDragged && detail !== 0) { justDragged = false; return; }
  justDragged = false;
  moveFocus = "box";
  setMini("open");
}
function collapseToPill(restoreFocus: boolean) {
  clearTip();
  activeDrag?.cancel();
  if (restoreFocus) moveFocus = "entry";
  setMini("hidden");
}
function togglePin() {
  clearTip();
  setMini(state.value === "pinned" ? "open" : "pinned");
}

// 寻找右栏顶栏停靠槽位：右栏可能按需挂载，首次出现后立刻停靠，展开时保留引用避免收起时二次重建丢焦点。
let dockObserver: MutationObserver | null = null;
function syncDock() {
  dockObserver?.disconnect();
  dockObserver = null;
  if (!docked.value) { dockTarget.value = null; return; }
  if (dockTarget.value?.isConnected) return;
  const pane = document.querySelector(".app-pane-right");
  if (!pane) { dockTarget.value = null; return; }
  const hit = pane.querySelector<HTMLElement>(".rp-chat-dock");
  if (hit) { dockTarget.value = hit; return; }
  dockObserver = new MutationObserver(() => {
    const found = pane.querySelector<HTMLElement>(".rp-chat-dock");
    if (found) {
      dockTarget.value = found;
      dockObserver?.disconnect();
      dockObserver = null;
    }
  });
  dockObserver.observe(pane, { childList: true, subtree: true });
}
watch([docked, open], () => {
  syncDock();
  if (!dockTarget.value?.isConnected) void nextTick(syncDock);
}, { immediate: true, flush: "sync" });

// 视口缩放或组件尺寸变化时按实际外框钳制锚点，保证窄屏 320px/390px 也不越界。
let boxObserver: ResizeObserver | null = null;
function clampVisible() {
  const el = open.value ? winEl.value : !docked.value ? pillEl.value : null;
  if (!el) return;
  const w = el.offsetWidth, h = el.offsetHeight;
  if (!w || !h) return;
  const top = titlebarClearance();
  if (open.value) winAnchor.value = clampMiniAnchor(winAnchor.value, window.innerWidth, window.innerHeight, w, h, top);
  else pillAnchor.value = clampMiniAnchor(pillAnchor.value, window.innerWidth, window.innerHeight, w, h, top);
}
watch([open, docked, winEl, pillEl], () => {
  boxObserver?.disconnect();
  boxObserver = null;
  const el = open.value ? winEl.value : !docked.value ? pillEl.value : null;
  if (!el) return;
  void nextTick(clampVisible);
  if (typeof ResizeObserver !== "undefined") {
    boxObserver = new ResizeObserver(clampVisible);
    boxObserver.observe(el);
  }
}, { flush: "post" });

// 贴底滚动：只在用户主动离开底部超过阈值后停止跟随；内容重排与图片加载由尺寸观察自动贴底。
let flowObserver: ResizeObserver | null = null;
function pinToBottom(smooth = false) {
  const el = bodyEl.value;
  if (!el) return;
  programmaticScroll = true;
  if (smooth && !minimalMotion()) el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  else el.scrollTop = el.scrollHeight;
  requestAnimationFrame(() => { programmaticScroll = false; });
}
function onBodyScroll() {
  const el = bodyEl.value;
  if (!el || programmaticScroll) return;
  const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
  following.value = dist <= 24;
  if (following.value) unseen.value = false;
}
function jumpToLatest() {
  following.value = true;
  unseen.value = false;
  pinToBottom(true);
}
watch([open, bodyEl, flowEl], () => {
  flowObserver?.disconnect();
  flowObserver = null;
  if (!open.value || !bodyEl.value) return;
  following.value = true;
  unseen.value = false;
  void nextTick(() => pinToBottom(false));
  if (flowEl.value && typeof ResizeObserver !== "undefined") {
    flowObserver = new ResizeObserver(() => {
      if (following.value) pinToBottom(false);
    });
    flowObserver.observe(flowEl.value);
  }
}, { flush: "post" });

// 打开/收起后按意图恢复焦点：等待对应目标元素实际挂载完成后才消耗意图，避免 Teleport 挂载时序丢焦点。
function flushFocus() {
  if (open.value && moveFocus === "box" && inputEl.value?.isConnected) {
    inputEl.value.focus({ preventScroll: true });
    moveFocus = null;
  } else if (!open.value && moveFocus === "entry" && pillEl.value?.isConnected) {
    // 从小窗收起并程序化还焦到胶囊时不主动弹出提示，让用户再次按 Esc 可直接退出全屏。
    suppressNextFocusTip = true;
    pillEl.value.focus({ preventScroll: true });
    moveFocus = null;
  }
}
watch([open, inputEl, pillEl], () => {
  clearTip();
  flushFocus();
  if (moveFocus) void nextTick(flushFocus);
}, { flush: "post" });

// 非常驻展开态：点击外部或按 Esc 收回胶囊（弹窗/预览打开时不误收）。
function onDocumentPointerDown(e: PointerEvent) {
  if (state.value !== "open" || previewImage.value) return;
  const target = e.target as Node | null;
  if (target && winEl.value?.contains(target)) return;
  if ((target as HTMLElement | null)?.closest?.(".n-modal,.n-popover,.n-dropdown-menu,[role='dialog'],[aria-modal='true']")) return;
  collapseToPill(false);
}
function onDocumentKeydown(e: KeyboardEvent) {
  if (state.value !== "open" || previewImage.value || activeDrag) return;
  if (e.key !== "Escape" || e.defaultPrevented || e.isComposing || e.keyCode === 229) return;
  if (activeTip.value) { clearTip(); e.preventDefault(); return; }
  const inside = !!(document.activeElement && winEl.value?.contains(document.activeElement));
  e.preventDefault();
  collapseToPill(inside);
}

onMounted(() => {
  window.addEventListener("resize", clampVisible);
  document.addEventListener("visibilitychange", revokeMiniPicker);
  document.addEventListener("pointerdown", onDocumentPointerDown, true);
  document.addEventListener("keydown", onDocumentKeydown);
});
onBeforeUnmount(() => {
  miniRetired = true;
  clearTip();
  activeDrag?.cancel();
  dockObserver?.disconnect();
  boxObserver?.disconnect();
  flowObserver?.disconnect();
  miniVisibility?.disconnect();
  window.removeEventListener("resize", clampVisible);
  document.removeEventListener("visibilitychange", revokeMiniPicker);
  document.removeEventListener("pointerdown", onDocumentPointerDown, true);
  document.removeEventListener("keydown", onDocumentKeydown);
});

// 只在小窗展开时投影尾部 40 条，关闭态零历史计算开销。
const items = computed<MiniItem<MiniAttachment>[]>(() => {
  if (!open.value || scope.sessionId == null) return [];
  const rows = c.state.messages.filter(m => m.session_id === scope.sessionId);
  return miniHistory(rows, MINI_MAX_ITEMS, miniTextOf, miniAttachmentsOf);
});
const shownStream = computed(() => (open.value && c.state.running ? c.state.live : ""));
const liveTools = computed(() => (open.value && c.state.running ? countLiveTools(c.state.toolEvents) : 0));
const queuedCount = computed(() => c.queue.view.value.items.length);
const sessionTitle = computed(() => scope.sessions.find(s => s.id === scope.sessionId)?.title || (en.value ? "Current chat" : "当前对话"));
const liveLine = computed(() => {
  if (c.state.status) return c.state.status;
  if (liveTools.value > 0) return en.value ? `Running ${liveTools.value} actions` : `正在执行 ${liveTools.value} 个操作`;
  if (shownStream.value) return en.value ? "Responding…" : "处理中…";
  return en.value ? "Waiting for response…" : "等待响应…";
});

watch([items, shownStream], () => {
  if (!open.value) return;
  if (following.value) pinToBottom(false);
  else if (items.value.length > 0 || shownStream.value) unseen.value = true;
}, { flush: "post" });

// 草稿与发送：完全复用主会话 c.draft / c.queue / c.local / c.upload / c.stop。
const hasContent = computed(() => !!(c.draft.value.text.trim() || c.draft.value.attachments.length || c.draft.value.refs.length));
const attachCap = computed(() => attachmentCapability(scope));
const attachAvailable = computed(() => attachCap.value === "ordinary" || attachCap.value === "isolated-text");
type MiniFileOwner = {
  epoch: number;
  project: number | null;
  session: number | null;
  route: typeof scope.route;
  profile: typeof scope.profile;
  profileState: typeof scope.profileState;
  draft: typeof c.draft.value;
  draftText: string;
  input: HTMLTextAreaElement;
  form: HTMLFormElement;
  source: HTMLElement;
};
let fileEpoch = 0;
let miniRetired = false;
let fileChooser: { dispose(): void } | null = null;
let fileUploadAbort: AbortController | null = null;
let miniVisibility: MutationObserver | undefined;
function drainMiniVisibility() {
  if (miniVisibility?.takeRecords().length) revokeMiniPicker();
}
function revokeMiniPicker() {
  ++fileEpoch;
  fileChooser?.dispose();
}
function invalidateMiniFiles() {
  revokeMiniPicker();
  fileUploadAbort?.abort();
  fileUploadAbort = null;
}
function ownsMiniOwner(owner: MiniFileOwner): boolean {
  drainMiniVisibility();
  const cap = attachmentCapability(scope);
  const hiddenSel = "[hidden],[inert],[aria-hidden='true']";
  return !miniRetired && owner.epoch === fileEpoch && open.value && scope.full && !c.local.managed &&
    scope.route === "chat" && owner.route === scope.route &&
    owner.project === scope.projectId && owner.session === scope.sessionId &&
    owner.session !== null && c.state.sessionId === owner.session &&
    owner.profile === scope.profile && owner.profileState === scope.profileState &&
    (cap === "ordinary" || cap === "isolated-text") &&
    c.draft.value === owner.draft && c.draft.value.text === owner.draftText &&
    inputEl.value === owner.input && formEl.value === owner.form &&
    owner.input.isConnected && !owner.input.disabled && !owner.input.readOnly &&
    owner.form.isConnected && owner.source.isConnected && !!winEl.value?.contains(owner.form) &&
    document.visibilityState === "visible" &&
    !owner.form.closest(hiddenSel) && !owner.input.closest(hiddenSel) && !owner.source.closest(hiddenSel);
}
function captureMiniOwner(source: EventTarget | null): MiniFileOwner | undefined {
  const input = inputEl.value, form = formEl.value;
  const src = source instanceof HTMLElement ? source : input;
  if (!input || !form || !(src instanceof HTMLElement)) return;
  drainMiniVisibility();
  const owner: MiniFileOwner = {
    epoch: fileEpoch, project: scope.projectId, session: scope.sessionId, route: scope.route,
    profile: scope.profile, profileState: scope.profileState,
    draft: c.draft.value, draftText: c.draft.value.text, input, form, source: src,
  };
  return ownsMiniOwner(owner) ? owner : undefined;
}
watch([winEl, formEl], () => {
  drainMiniVisibility();
  miniVisibility?.disconnect();
  miniVisibility = undefined;
  const form = formEl.value;
  if (!form || miniRetired) return;
  const observer = new MutationObserver((records) => {
    if (records.length && miniVisibility === observer) revokeMiniPicker();
  });
  miniVisibility = observer;
  for (let node: HTMLElement | null = form; node; node = node.parentElement) {
    observer.observe(node, { attributes: true, attributeFilter: ["hidden", "inert", "aria-hidden"] });
  }
}, { flush: "post" });
watch([() => scope.projectId, () => scope.sessionId, () => scope.route, () => scope.profile,
  () => scope.profileState, () => scope.full, () => scope.commands, open, () => c.local.managed,
  () => c.state.sessionId, inputEl], invalidateMiniFiles, { flush: "sync" });
watch([() => c.draft.value, () => c.draft.value.text], revokeMiniPicker, { flush: "sync" });
onBeforeUnmount(() => {
  miniRetired = true;
  miniVisibility?.disconnect();
  miniVisibility = undefined;
  invalidateMiniFiles();
});
const localHint = computed(() => {
  const b = c.local.bound.value;
  if (b.state === "revoking") return en.value ? "Revoking local model access." : "正在撤销本机模型权限。";
  if (b.state !== "ready") return en.value ? "Local model is unavailable or not authorized." : "本机模型不可用或尚未授权。";
  if (scope.sessionId !== b.sessionId || scope.projectId !== b.projectId) {
    return en.value ? "Open the authorized conversation." : "请打开获得授权的新会话。";
  }
  return en.value ? "Authorized for first plain text message only." : "已授权本机模型，仅发送新会话的首条纯文本。";
});

watch([() => c.draft.value.text, open], () => {
  void nextTick(() => {
    const ta = inputEl.value;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(ta.scrollHeight, 120)}px`;
  });
}, { flush: "post" });

function onInput(e: Event) {
  c.setDraft({ text: (e.target as HTMLTextAreaElement).value });
}
function onPaste(e: ClipboardEvent) {
  if (c.local.managed) return;
  const list = e.clipboardData?.items;
  if (!list) return;
  const files: File[] = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i].kind === "file") {
      const file = list[i].getAsFile();
      if (file) files.push(file);
    }
  }
  if (!files.length) return;
  e.preventDefault();
  const cap = attachCap.value;
  if (cap === "unknown") {
    scope.notify(en.value ? "Attachment capability is unconfirmed; draft kept." : "当前工作区附件能力尚未确认或握手失败，已保留原草稿。");
    return;
  }
  if (cap !== "ordinary" && !(cap==="isolated-text"&&scope.profile?.imageUploads&&e.isTrusted)) {
    const rel = scope.profile?.release === true;
    scope.notify(cap === "isolated-text"
      ? (en.value ? (rel ? "This workspace accepts .txt/.md/.csv/.tsv files via attach; draft kept." : "Isolated workspace accepts .txt/.md/.csv/.tsv files via attach; draft kept.") : (rel ? "当前工作区不支持直接粘贴图片或二进制文件，已保留原草稿。" : "独立工作区不支持直接粘贴图片或二进制文件，已保留原草稿。"))
      : (en.value ? (rel ? "Attachments are disabled; draft kept." : "Attachments are disabled in this isolated workspace; draft kept.") : (rel ? "当前工作区未启用附件，已保留原草稿。" : "当前独立工作区未启用附件，已保留原草稿。")));
    return;
  }
  const owner = captureMiniOwner(e.currentTarget);
  if (owner) uploadScoped(files, owner);
}
function onDrop(e: DragEvent) {
  const files = e.dataTransfer?.files;
  if (!files?.length) return;
  e.preventDefault();
  if (c.local.managed) {
    scope.notify(en.value ? "Managed local model accepts plain text only; draft kept." : "当前受管本机模型仅支持纯文本，已保留原草稿。");
    return;
  }
  const cap = attachCap.value;
  if (cap === "unknown") {
    scope.notify(en.value ? "Attachment capability is unconfirmed; draft kept." : "当前工作区附件能力尚未确认或握手失败，已保留原草稿。");
    return;
  }
  if (cap === "isolated-disabled") { void c.files.capable(); return; }
  const owner = captureMiniOwner(inputEl.value ?? e.currentTarget);
  if (owner) uploadScoped(Array.from(files), owner);
}
function uploadScoped(files: File[], owner: MiniFileOwner) {
  if (!files.length || !ownsMiniOwner(owner)) return;
  fileUploadAbort?.abort();
  const ctl = new AbortController();
  fileUploadAbort = ctl;
  queueMicrotask(() => {
    if (ctl.signal.aborted || !ownsMiniOwner(owner)) {
      if (fileUploadAbort === ctl) fileUploadAbort = null;
      return;
    }
    void c.upload(files, ctl.signal).finally(() => {
      if (fileUploadAbort === ctl) fileUploadAbort = null;
    });
  });
}
function pickFiles(e?: MouseEvent) {
  if (c.local.managed) return;
  const cap = attachCap.value;
  if (cap === "unknown") {
    scope.notify(en.value ? "Attachment capability is unconfirmed; draft kept." : "当前工作区附件能力尚未确认或握手失败，已保留原草稿。");
    return;
  }
  if (cap === "isolated-disabled") { void c.files.capable(); return; }
  const owner = captureMiniOwner(e?.currentTarget ?? null), host = attachHost.value;
  if (!owner || !host?.isConnected) return;
  fileChooser?.dispose();
  const el = document.createElement("input");
  el.type = "file";
  el.hidden = true;
  el.multiple = true;
  if (cap === "isolated-text") el.accept = attachmentTypes(scope);
  const changed = (ev: Event) => {
    if (fileChooser !== ticket || ev.currentTarget !== el || ev.target !== el) return;
    const files = ownsMiniOwner(owner) ? Array.from(el.files ?? []) : [];
    ticket.dispose();
    if (files.length) uploadScoped(files, owner);
  };
  const ticket = {
    dispose() {
      el.removeEventListener("change", changed);
      el.removeEventListener("cancel", ticket.dispose);
      el.value = "";
      el.remove();
      if (fileChooser === ticket) fileChooser = null;
    },
  };
  fileChooser = ticket;
  el.addEventListener("change", changed);
  el.addEventListener("cancel", ticket.dispose);
  host.appendChild(el);
  try { el.click(); } catch { ticket.dispose(); }
}
function removeDraftItem(index: number, kind: "attachments" | "refs") {
  c.setDraft({ [kind]: c.draft.value[kind].filter((_, i) => i !== index) });
}
function submitFromMini(reverse = false) {
  following.value = true;
  unseen.value = false;
  if (c.local.managed) {
    if (c.local.maySend() && c.draft.value.text.trim()) void c.local.send();
    return;
  }
  c.queue.submit(reverse);
}
function onInputKeydown(e: KeyboardEvent) {
  if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) return;
  if (c.local.managed) {
    if (e.defaultPrevented || e.isComposing || e.keyCode === 229 || e.key !== "Enter" || e.shiftKey) return;
    e.preventDefault();
    if (!e.repeat) submitFromMini(false);
    return;
  }
  if (!e.defaultPrevented && !e.isComposing && e.keyCode !== 229 && e.key === "Enter" && !e.shiftKey) {
    following.value = true;
    unseen.value = false;
  }
  c.queue.key(e);
}
function onFormSubmit() {
  if (c.local.managed) { submitFromMini(); return; }
  if (c.state.running && !hasContent.value) { void c.stop(); return; }
  if (hasContent.value) submitFromMini();
}
function mediaOf(rawUrl: string) {
  return safeMediaUrl(rawUrl, resolveFileUrl);
}
function openPreview(url: string, title: string) {
  const safe = mediaOf(url);
  if (safe) openLightbox(safe, title);
}

const iconMessage = "M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z";
const iconPin = "M12 17v5M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V7a1 1 0 0 1 1-1 2 2 0 0 0 0-4H8a2 2 0 0 0 0 4 1 1 0 0 1 1 1z";
const iconMinus = "M5 12h14";
const iconAttach = "m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48";
const iconSend = "M12 20V4m-7 7 7-7 7 7";
const iconStop = "M6 6h12v12H6z";
const iconDown = "M12 5v14m-6-6 6 6 6-6";
const iconTool = "M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z";
</script>

<template>
  <Teleport v-if="!open && docked && dockTarget" :to="dockTarget">
    <NTooltip class="wb-window-hint" role="tooltip" placement="bottom" trigger="manual" :show="activeTip === 'entry'" :keep-alive-on-hover="false">
      <template #trigger>
        <button ref="pillEl" type="button" class="mini-chat-pill" data-mini-entry="vue" aria-haspopup="dialog"
          :aria-label="en ? 'Open chat (draggable)' : '打开对话小窗（可拖动）'"
          @mouseenter="scheduleTip('entry')" @mouseleave="clearTip" @focus="onTipFocus('entry', $event)" @blur="clearTip"
          @keydown="onTipKeydown('entry', $event)"
          @pointerdown="startDrag('pill', $event)" @pointermove="moveDrag" @pointerup="endDrag"
          @click="openFromPill($event.detail)">
          <Glyph :path="iconMessage" :size="16" />
          <span>{{ en ? "Chat" : "对话" }}</span>
          <NSpin v-if="c.state.running" :size="12" aria-hidden="true" />
        </button>
      </template>
      {{ en ? "Open chat or drag out of the toolbar" : "打开主对话，可拖出工具栏" }}
    </NTooltip>
  </Teleport>

  <NTooltip v-else-if="!open" class="wb-window-hint" role="tooltip" placement="top" trigger="manual" :show="activeTip === 'entry'" :keep-alive-on-hover="false">
    <template #trigger>
      <button ref="pillEl" type="button" class="mini-chat-pill" data-mini-entry="vue" aria-haspopup="dialog"
        :style="{ right: pillAnchor.right + 'px', bottom: pillAnchor.bottom + 'px' }"
        :aria-label="en ? 'Open chat (draggable)' : '打开对话小窗（可拖动）'"
        @mouseenter="scheduleTip('entry')" @mouseleave="clearTip" @focus="onTipFocus('entry', $event)" @blur="clearTip"
        @keydown="onTipKeydown('entry', $event)"
        @pointerdown="startDrag('pill', $event)" @pointermove="moveDrag" @pointerup="endDrag"
        @click="openFromPill($event.detail)">
        <Glyph :path="iconMessage" :size="16" />
        <span>{{ en ? "Chat" : "对话" }}</span>
        <NSpin v-if="c.state.running" :size="12" aria-hidden="true" />
      </button>
    </template>
    {{ en ? "Open chat (draggable)" : "打开主对话（可拖动）" }}
  </NTooltip>

  <div v-else ref="winEl" class="mini-chat" :class="{ 'is-pinned': state === 'pinned' }"
    data-mini-window="vue" :data-mini-pinned="state === 'pinned' ? 'true' : undefined"
    :style="{ right: winAnchor.right + 'px', bottom: winAnchor.bottom + 'px' }"
    role="dialog" :aria-label="en ? 'Main chat mini window' : '主对话小窗'" @dragover.prevent @drop="onDrop">
    <div class="mini-chat-head" data-mini-heading="vue"
      @pointerdown="startDrag('win', $event)" @pointermove="moveDrag" @pointerup="endDrag">
      <Glyph :path="iconMessage" :size="16" />
      <span class="mini-chat-title">{{ sessionTitle }}</span>
      <span class="mini-chat-state" :data-running="c.state.running ? '1' : '0'">
        {{ c.state.running ? (en ? "Running" : "执行中") : queuedCount > 0 ? (en ? `${queuedCount} queued` : `${queuedCount} 条待发送`) : "" }}
      </span>
      <div class="mini-chat-head-actions">
        <NTooltip class="wb-window-hint" role="tooltip" placement="bottom" trigger="manual" :show="activeTip === 'pin'" :keep-alive-on-hover="false">
          <template #trigger>
            <span class="mini-chat-tip-slot" @mouseenter="scheduleTip('pin')" @mouseleave="clearTip"
              @focusin="onTipFocus('pin', $event)" @focusout="clearTip" @keydown="onTipKeydown('pin', $event)">
              <NButton size="small" quaternary class="ui-icon-btn mini-chat-btn" :class="{ 'is-on': state === 'pinned' }"
                :aria-label="en ? 'Pin chat' : '常驻显示'" :aria-pressed="state === 'pinned'" @click="togglePin">
                <Glyph :path="iconPin" :size="15" />
              </NButton>
            </span>
          </template>
          {{ state === "pinned" ? (en ? "Unpin (close on outside click)" : "取消常驻（点击外部会收起）") : (en ? "Pin chat" : "常驻显示") }}
        </NTooltip>
        <NTooltip class="wb-window-hint" role="tooltip" placement="bottom" trigger="manual" :show="activeTip === 'collapse'" :keep-alive-on-hover="false">
          <template #trigger>
            <span class="mini-chat-tip-slot" @mouseenter="scheduleTip('collapse')" @mouseleave="clearTip"
              @focusin="onTipFocus('collapse', $event)" @focusout="clearTip" @keydown="onTipKeydown('collapse', $event)">
              <NButton size="small" quaternary class="ui-icon-btn mini-chat-btn"
                :aria-label="en ? 'Collapse chat' : '收起对话小窗'" @click="collapseToPill(true)">
                <Glyph :path="iconMinus" :size="15" />
              </NButton>
            </span>
          </template>
          {{ en ? "Collapse chat" : "收起对话小窗" }}
        </NTooltip>
      </div>
    </div>

    <div ref="bodyEl" class="mini-chat-body" @scroll.passive="onBodyScroll">
      <div ref="flowEl" class="mini-chat-flow">
        <div v-if="items.length === 0 && !shownStream && !c.state.running" class="mini-chat-empty ui-empty"><DadaMascot :size="56"/>
          {{ en ? "No messages yet. Type below to continue." : "还没有对话，在下方输入开始" }}
        </div>
        <template v-for="item in items" :key="item.key">
          <div v-if="item.kind === 'user'" class="mini-chat-user-wrap">
            <div v-if="item.atts.length > 0" class="mini-chat-atts">
              <template v-for="(att, i) in item.atts" :key="`${att.url}-${i}`">
                <button v-if="isMiniImage(att) && mediaOf(att.url)" type="button" class="mini-chat-thumb"
                  :aria-label="(en ? 'View image ' : '查看图片 ') + att.filename" @click="openPreview(att.url, att.filename)">
                  <img :src="mediaOf(att.url)" :alt="att.filename" loading="lazy" decoding="async" />
                </button>
                <span v-else class="mini-chat-file"><span>{{ att.filename }}</span></span>
              </template>
            </div>
            <div v-if="item.text" class="mini-chat-user">{{ item.text }}</div>
          </div>
          <div v-else-if="item.kind === 'tools'" class="mini-chat-tools">
            <span class="mini-chat-tools-ic"><Glyph :path="iconTool" :size="14" /></span>
            <span>
              {{ toolActionLabel(item.last, en) }}
              <em v-if="item.count > 1" class="mini-chat-tools-more">{{ en ? `(${item.count} actions)` : `等 ${item.count} 个操作` }}</em>
            </span>
          </div>
          <div v-else-if="item.kind === 'error'" class="mini-chat-error" role="alert">{{ item.text }}</div>
          <div v-else-if="item.kind === 'image' && mediaOf(item.url)" class="mini-chat-shot">
            <button type="button" class="mini-chat-thumb is-shot" :aria-label="(en ? 'View ' : '查看') + item.title"
              @click="openPreview(item.url, item.title)">
              <img :src="mediaOf(item.url)" :alt="item.title" loading="lazy" decoding="async" />
            </button>
          </div>
          <div v-else-if="item.kind === 'ai'" class="mini-chat-ai turn-agent-text">
            <Markup :source="item.text" :model="c.model.value" />
          </div>
        </template>
        <div v-if="shownStream" class="mini-chat-ai turn-agent-text is-streaming">
          <Markup :source="shownStream" :model="c.model.value" live />
        </div>
        <div v-if="c.state.running" class="mini-chat-tools is-running" role="status">
          <NSpin :size="12" aria-hidden="true" />
          <span>{{ liveLine }}</span>
        </div>
      </div>
    </div>

    <button v-if="unseen && !following" type="button" class="mini-chat-jump" @click="jumpToLatest">
      <Glyph :path="iconDown" :size="13" />
      <span>{{ en ? "New messages" : "有新消息" }}</span>
    </button>

    <div v-if="c.local.managed" class="mini-chat-notice" role="status" :data-local-model-state="c.local.bound.value.state">
      <span>{{ localHint }}</span>
      <NButton quaternary size="tiny" @click="scope.openSettings('models')">{{ en ? "Local model settings" : "本机模型设置" }}</NButton>
      <NButton quaternary size="tiny" @click="c.local.refresh()">{{ en ? "Refresh authorization" : "刷新授权" }}</NButton>
    </div>
    <div v-else-if="c.decisionPending.value" class="mini-chat-notice" role="status">
      <span>{{ en ? "Pending approval or plan confirmation in main view." : "当前会话有待处理审批或计划，退出全屏可查看。" }}</span>
      <NButton quaternary size="tiny" @click="scope.setFull(false)">{{ en ? "Return to main chat" : "返回主对话" }}</NButton>
    </div>

    <div v-if="!c.local.managed && (c.draft.value.attachments.length || c.draft.value.refs.length)" class="mini-chat-pending"
      :aria-label="en ? 'Pending attachments' : '待发送附件'">
      <NTag v-for="(file, i) in c.draft.value.attachments" :key="'att-' + i" size="small" closable @close="removeDraftItem(i, 'attachments')">
        {{ String(file.name || file.filename || (en ? 'File ' : '附件 ') + (i + 1)) }}
      </NTag>
      <NTag v-for="(refItem, i) in c.draft.value.refs" :key="'ref-' + i" size="small" closable @close="removeDraftItem(i, 'refs')">
        {{ referenceLabel(refItem) }}
      </NTag>
      <small v-if="c.draft.value.attachments.length && (scope.profile?.isolated || attachCap === 'unknown')" class="native-ref-note">
        {{ attachCap === 'unknown'
          ? (en ? 'Workspace attachment capability is unconfirmed; remove before sending.' : '当前工作区附件能力尚未确认，请先移除附件再发送。')
          : !attachAvailable
          ? (en ? 'Attachments are disabled in this workspace; remove before sending.' : '当前工作区未启用附件，请先移除。')
          : (en ? 'Sending shares these files with the selected model.' : '发送时将提供给所选模型。') }}
      </small>
    </div>

    <form ref="formEl" class="mini-chat-composer" @submit.prevent="onFormSubmit">
      <template v-if="!c.local.managed">
        <span ref="attachHost" hidden aria-hidden="true" />
        <NTooltip class="wb-window-hint" role="tooltip" placement="top" trigger="manual" :show="activeTip === 'attach'" :keep-alive-on-hover="false">
          <template #trigger>
            <span class="mini-chat-tip-slot" @mouseenter="scheduleTip('attach')" @mouseleave="clearTip"
              @focusin="onTipFocus('attach', $event)" @focusout="clearTip" @keydown="onTipKeydown('attach', $event)">
              <NButton size="small" quaternary class="mini-chat-action" :loading="c.uploading.value"
                :disabled="!attachAvailable"
                :aria-label="attachCap === 'unknown' ? (en ? 'Attachment capability unavailable' : '正在确认或未取得附件能力') : attachAvailable ? (en ? 'Add attachment' : '添加附件') : (en ? 'Attachments unavailable' : (scope.profile?.release ? '当前工作区未启用附件' : '当前独立工作区未启用附件'))" @click="pickFiles">
                <Glyph :path="iconAttach" :size="15" />
              </NButton>
            </span>
          </template>
          {{ attachCap === "unknown"
            ? (en ? "Workspace capabilities are still loading or unconfirmed" : "正在等待或未取得工作区能力握手")
            : attachAvailable
            ? (en ? "Add attachment (or paste)" : "添加附件（也可直接粘贴）")
            : (en ? (scope.profile?.release ? "Attachments are disabled" : "Attachments are disabled in this isolated workspace") : (scope.profile?.release ? "当前工作区未启用附件" : "当前独立工作区未启用附件")) }}
        </NTooltip>
      </template>
      <NativeReferences :scope="scope" :conversation="c" :field="inputEl" :disabled="!open"/>
      <textarea ref="inputEl" class="mini-chat-input" rows="1" :value="c.draft.value.text"
        :aria-label="en ? 'Mini chat input' : '对话小窗输入框'"
        :placeholder="c.state.running ? (en ? 'Running · Enter to queue, Alt+Enter to switch' : '任务运行中 · Enter 排队，Alt+Enter 切换') : (en ? 'Continue chat, Enter to send' : '继续对话，Enter 发送')"
        @input="onInput" @paste="onPaste" @keydown="onInputKeydown" />
      <div class="mini-chat-controls">
        <NButton v-if="c.local.managed" attr-type="submit" type="primary" size="small" class="mini-chat-action"
          :loading="c.local.creating.value" :disabled="!c.local.maySend() || !c.draft.value.text.trim()"
          :aria-label="en ? 'Send first local message' : '发送首条本机消息'">
          <Glyph :path="iconSend" :size="15" />
        </NButton>
        <template v-else>
          <NButton v-if="c.state.running && hasContent" attr-type="button" size="small" class="mini-chat-queue-btn"
            :disabled="c.queue.locked()" :loading="c.queue.delivering.value" @click="submitFromMini(false)">
            {{ c.queue.label.value }}
          </NButton>
          <NButton :attr-type="c.state.running ? 'button' : 'submit'" :type="c.state.running ? 'default' : 'primary'" size="small" class="mini-chat-action"
            :loading="c.state.running ? c.stopping.value : c.busy.value || c.queue.delivering.value"
            :disabled="c.state.running ? !c.state.runId : c.queue.delivering.value || c.decisionPending.value || c.uploading.value || !hasContent"
            :aria-label="c.state.running ? (en ? 'Stop' : '停止') : (en ? 'Send' : '发送')"
            @click="c.state.running ? void c.stop() : undefined">
            <Glyph :path="c.state.running ? iconStop : iconSend" :size="15" />
          </NButton>
        </template>
      </div>
    </form>


  </div>
</template>
