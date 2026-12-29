<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { NTooltip } from "naive-ui";
import { requestOpenVoiceModels, voiceApi } from "../../core/voiceApi";
import { voicePrefs } from "../../core/voicePrefs";
import { startContinuousVoiceRecorder, type ContinuousVoiceSession } from "../../core/voiceRecorder";
import { tryStartStreamingVoiceSession, type StreamingVoiceSession } from "../../core/voiceStreamClient";
import { stopSpeaking, ttsEnabled, ttsSpeaking } from "../../core/voiceTts";

const props = withDefaults(
  defineProps<{
    disabled?: boolean;
    en?: boolean;
    compact?: boolean;
    sessionId?: number | null;
  }>(),
  { disabled: false, en: false, compact: false, sessionId: null },
);

const emit = defineEmits<{
  (e: "transcript", text: string): void;
  (e: "refined", raw: string, refined: string): void;
  (e: "preview", text: string, status: "idle" | "listening" | "transcribing" | "refining"): void;
  (e: "error", message: string): void;
}>();

const state = ref<"idle" | "starting" | "recording" | "refining">("idle");
const speaking = ref(false);
const inFlight = ref(0);
const previewText = ref("");
const activePartial = ref("");
const bars = ref<number[]>([0.22, 0.35, 0.45, 0.35, 0.22]);
const elapsed = ref(0);
interface RecordingRun {
  id: number;
  sessionId: number | null;
  controller: AbortController;
  queue: string[];
  draining: boolean;
  drainWaiters: Array<() => void>;
  recorder: ContinuousVoiceSession | null;
  streamSession: StreamingVoiceSession | null;
}
let currentRun: RecordingRun | null = null;
let generation = 0;
let disposed = false;

function isCurrent(run: RecordingRun) {
  return !disposed && currentRun === run && !run.controller.signal.aborted
    && run.sessionId === (props.sessionId ?? null);
}

const timerLabel = computed(() => {
  const m = Math.floor(elapsed.value / 60);
  const s = elapsed.value % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
});

function combinedPreview() {
  const base = previewText.value.trim();
  const part = activePartial.value.trim();
  if (!part) return base;
  if (!base) return part;
  return `${base}${/[，。！？,.!?；;：:\s]$/.test(base) ? "" : "，"}${part}`;
}

function emitPreview(nextStatus?: "idle" | "listening" | "transcribing" | "refining") {
  const st = nextStatus ?? (state.value === "refining" ? "refining" : state.value === "recording" ? (inFlight.value > 0 ? "transcribing" : "listening") : "idle");
  emit("preview", combinedPreview(), st);
}

function appendPreview(segment: string) {
  const clean = segment.trim();
  if (!clean) return;
  previewText.value = previewText.value ? `${previewText.value}${/[，。！？,.!?；;：:\s]$/.test(previewText.value) ? "" : "，"}${clean}` : clean;
  emitPreview();
}

function notifyDrainIdle(run: RecordingRun) {
  if (!isCurrent(run) || (!run.draining && !run.queue.length)) {
    run.drainWaiters.splice(0).forEach((fn) => fn());
  }
}

function offerVoiceModels(run: RecordingRun) {
  if (!isCurrent(run)) return;
  cancelRecording();
  const ticket = generation;
  requestOpenVoiceModels({ autoStart: () => {
    if (!disposed && generation === ticket) void beginRecording(false);
  } });
}

async function drainQueue(run: RecordingRun) {
  if (run.draining || !isCurrent(run)) return;
  run.draining = true;
  try {
    while (run.queue.length && isCurrent(run)) {
      const audio_base64 = run.queue.shift()!;
      inFlight.value += 1;
      emitPreview();
      try {
        const res = await voiceApi.transcribe({
          audio_base64,
          language: props.en ? "en-US" : "zh-CN",
        });
        if (isCurrent(run) && res.text?.trim()) {
          appendPreview(res.text);
        }
      } catch (e) {
        if (isCurrent(run)) {
          const msg = e instanceof Error ? e.message : String(e || "");
          if (msg.includes("NO_STT_MODEL")) {
            offerVoiceModels(run);
            break;
          }
          emit("error", msg || (props.en ? "Transcription failed" : "语音转文字失败"));
        }
      } finally {
        if (isCurrent(run)) {
          inFlight.value = Math.max(0, inFlight.value - 1);
          emitPreview();
        }
      }
    }
  } finally {
    run.draining = false;
    notifyDrainIdle(run);
  }
}

function waitDrained(run: RecordingRun): Promise<void> {
  if (!isCurrent(run) || (!run.draining && !run.queue.length)) return Promise.resolve();
  return new Promise((resolve) => { run.drainWaiters.push(resolve); });
}

async function beginRecording(checkStatus = true) {
  // Lock synchronously, before status checks, socket negotiation or microphone permission.
  if (disposed || props.disabled || state.value !== "idle") return;
  const run: RecordingRun = {
    id: ++generation,
    sessionId: props.sessionId ?? null,
    controller: new AbortController(),
    queue: [],
    draining: false,
    drainWaiters: [],
    recorder: null,
    streamSession: null,
  };
  currentRun = run;
  state.value = "starting";
  stopSpeaking();
  previewText.value = "";
  activePartial.value = "";
  inFlight.value = 0;
  elapsed.value = 0;
  speaking.value = false;
  const signal = run.controller.signal;
  const callbacks = {
    signal,
    onLevels: (lv: number[]) => { if (isCurrent(run)) bars.value = lv; },
    onElapsed: (sec: number) => { if (isCurrent(run)) elapsed.value = sec; },
    onSpeaking: (sp: boolean) => { if (isCurrent(run)) speaking.value = sp; },
  };
  try {
    if (checkStatus) {
      const status = await voiceApi.status().catch(() => null);
      if (!isCurrent(run)) return;
      if (status && !status.ready) {
        offerVoiceModels(run);
        return;
      }
    }
    // plan-r0108-13: prefer 160ms streaming ASR; fall back to continuous offline dictation.
    const streaming = await tryStartStreamingVoiceSession({
      ...callbacks,
      language: props.en ? "en-US" : "zh-CN",
      onPartial: (txt) => {
        if (!isCurrent(run)) return;
        activePartial.value = txt;
        emitPreview("listening");
      },
      onFinal: (txt) => {
        if (!isCurrent(run)) return;
        activePartial.value = "";
        appendPreview(txt);
      },
      onError: (msg) => {
        if (isCurrent(run)) emit("error", msg);
      },
    });
    if (!isCurrent(run)) {
      streaming?.cancel();
      return;
    }
    if (streaming) {
      run.streamSession = streaming;
    } else {
      const continuous = await startContinuousVoiceRecorder({
        ...callbacks,
        silenceEndpointMs: voicePrefs.value.silenceEndpointMs,
        vadSensitivity: voicePrefs.value.vadSensitivity,
        onUtterance: (wav) => {
          if (!isCurrent(run)) return;
          run.queue.push(wav);
          void drainQueue(run);
        },
      });
      if (!isCurrent(run)) {
        continuous.cancel();
        return;
      }
      run.recorder = continuous;
    }
    state.value = "recording";
    emitPreview("listening");
  } catch (e) {
    if (!isCurrent(run)) return;
    cancelRecording();
    emit("error", e instanceof Error ? e.message : (props.en ? "Microphone unavailable" : "无法访问麦克风，请检查权限"));
  }
}

async function onMicClick() {
  if (props.disabled || state.value === "starting" || state.value === "refining") return;
  if (state.value === "recording") {
    await finishRecording();
    return;
  }
  await beginRecording();
}

async function finishRecording() {
  const run = currentRun;
  if (!run || !isCurrent(run) || state.value !== "recording" || (!run.recorder && !run.streamSession)) return;
  state.value = "refining";
  speaking.value = false;
  try {
    if (run.streamSession) {
      emitPreview("transcribing");
      await run.streamSession.flushAndStop();
    } else if (run.recorder) {
      run.recorder.flushAndStop();
      emitPreview(inFlight.value > 0 || run.queue.length > 0 ? "transcribing" : "listening");
      await waitDrained(run);
    }
  } catch (e) {
    if (isCurrent(run)) {
      cancelRecording();
      emit("error", e instanceof Error ? e.message : (props.en ? "Transcription failed" : "语音转文字失败"));
    }
    return;
  }
  if (!isCurrent(run)) return;
  const raw = combinedPreview();
  currentRun = null;
  previewText.value = "";
  activePartial.value = "";
  state.value = "idle";
  emitPreview("idle");
  if (!raw || disposed || generation !== run.id) return;
  // Keep the non-blocking background correction; never apply an old run to a new session/draft.
  emit("transcript", raw);
  if (voicePrefs.value.voiceRefineEnabled && !disposed && generation === run.id) {
    const modelId = voicePrefs.value.voiceRefineModelId || 0;
    void voiceApi.refine({
      text: raw,
      session_id: run.sessionId,
      model_id: modelId,
      timeout_ms: 5000,
    }).then((refined) => {
      const next = refined?.text?.trim();
      if (!disposed && generation === run.id && run.sessionId === (props.sessionId ?? null) && next && next !== raw) {
        emit("refined", raw, next);
      }
    }).catch(() => { /* Keep the committed draft on correction failure. */ });
  }
}

function cancelRecording() {
  // Invalidate first so all late startup, audio, and transcription callbacks become no-ops.
  generation += 1;
  const run = currentRun;
  currentRun = null;
  if (run) {
    run.controller.abort();
    run.queue.length = 0;
    run.streamSession?.cancel();
    run.recorder?.cancel();
    notifyDrainIdle(run);
  }
  inFlight.value = 0;
  speaking.value = false;
  previewText.value = "";
  activePartial.value = "";
  state.value = "idle";
  emitPreview("idle");
}

function openSettings() {
  requestOpenVoiceModels();
}

function onKeydown(e: KeyboardEvent) {
  if (e.key === "Escape" && (state.value === "starting" || state.value === "recording")) {
    e.stopPropagation();
    cancelRecording();
  }
}

watch(() => props.sessionId, () => cancelRecording(), { flush: "sync" });
watch(() => props.disabled, (disabled) => {
  if (disabled && state.value === "starting") cancelRecording();
}, { flush: "sync" });
onMounted(() => window.addEventListener("keydown", onKeydown, true));
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKeydown, true);
  disposed = true;
  cancelRecording();
});
</script>

<template>
  <span class="cc-voice-slot" :class="{ 'is-recording': state === 'recording', 'is-compact': compact }">
    <template v-if="state === 'recording'">
      <span class="cc-voice-pill" :class="{ 'is-speaking': speaking }" role="status" aria-live="polite">
        <span class="cc-voice-bars" aria-hidden="true">
          <i v-for="(lv, idx) in bars" :key="idx" :style="{ transform: `scaleY(${lv.toFixed(2)})` }" />
        </span>
        <span class="cc-voice-time">{{ timerLabel }}</span>
        <span v-if="inFlight > 0" class="cc-voice-busy-tag">{{ en ? "Converting…" : "识别中…" }}</span>
        <NTooltip placement="top" :keep-alive-on-hover="false">
          <template #trigger>
            <button
              type="button"
              class="cc-voice-pill-btn is-done"
              :aria-label="en ? 'Confirm voice draft' : '确认写入输入框'"
              @mousedown.prevent
              @click="finishRecording"
            >
              <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <polyline points="20 6 9 17 4 12" />
              </svg>
            </button>
          </template>
          {{ en ? "Confirm into input" : "确认写入光标处" }}
        </NTooltip>
        <NTooltip placement="top" :keep-alive-on-hover="false">
          <template #trigger>
            <button
              type="button"
              class="cc-voice-pill-btn"
              :aria-label="en ? 'Discard voice draft' : '取消语音输入'"
              @mousedown.prevent
              @click="cancelRecording"
            >
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" aria-hidden="true">
                <line x1="18" y1="6" x2="6" y2="18" />
                <line x1="6" y1="6" x2="18" y2="18" />
              </svg>
            </button>
          </template>
          {{ en ? "Cancel (Esc)" : "取消并撤回预览（Esc）" }}
        </NTooltip>
      </span>
    </template>
    <template v-else>
      <NTooltip placement="top" :keep-alive-on-hover="false">
        <template #trigger>
          <button
            type="button"
            class="cc-voice-btn"
            :class="{ 'is-busy': state === 'starting' || state === 'refining', 'is-speaking': ttsSpeaking }"
            :disabled="disabled || state === 'starting' || state === 'refining'"
            :aria-label="state === 'starting' ? (en ? 'Opening microphone (Esc to cancel)' : '正在打开麦克风（Esc 取消）') : state === 'refining' ? (en ? 'Finishing…' : '正在收尾…') : (en ? 'Voice input' : '实时语音输入')"
            @mousedown.prevent
            @click="onMicClick"
            @contextmenu.prevent="openSettings"
          >
            <span v-if="state === 'starting' || state === 'refining'" class="cc-voice-spin" aria-hidden="true" />
            <svg v-else width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <rect x="9" y="2" width="6" height="12" rx="3" />
              <path d="M5 10a7 7 0 0 0 14 0" />
              <line x1="12" y1="19" x2="12" y2="22" />
              <line x1="8" y1="22" x2="16" y2="22" />
            </svg>
            <span v-if="ttsEnabled" class="cc-voice-tts-dot" aria-hidden="true" />
          </button>
        </template>
        {{
          state === "starting"
            ? (en ? "Opening microphone (Esc to cancel)" : "正在打开麦克风（Esc 取消）")
            : state === "refining"
            ? (en ? "Refining text…" : "正在校对错别字…")
            : (en ? "Real-time voice input (right-click for settings)" : "实时语音听写：停顿自动转灰色预览，点 ✓ 校对变黑")
        }}
      </NTooltip>
    </template>
  </span>
</template>

<style scoped>
.cc-voice-slot {
  display: inline-flex;
  align-items: center;
  flex-shrink: 0;
}
.cc-voice-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 30px;
  height: 30px;
  border: 1px solid transparent;
  border-radius: var(--r-md, 8px);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--dur-fast, 150ms) ease, color var(--dur-fast, 150ms) ease, border-color var(--dur-fast, 150ms) ease;
}
.cc-voice-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  color: var(--text-primary);
}
.cc-voice-btn:disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.cc-voice-btn.is-speaking {
  color: var(--accent, #2563eb);
}
.cc-voice-tts-dot {
  position: absolute;
  top: 5px;
  right: 5px;
  width: 5px;
  height: 5px;
  border-radius: 999px;
  background: var(--accent, #2563eb);
}
.cc-voice-spin {
  width: 14px;
  height: 14px;
  border: 2px solid color-mix(in srgb, var(--accent, #2563eb) 28%, transparent);
  border-top-color: var(--accent, #2563eb);
  border-radius: 999px;
  animation: ccVoiceSpin 0.8s linear infinite;
}
@keyframes ccVoiceSpin {
  to { transform: rotate(360deg); }
}
.cc-voice-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 6px 0 10px;
  border-radius: 999px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-hover, var(--border));
  color: var(--text-primary);
  font-size: 12px;
  transition: border-color 150ms ease;
}
.cc-voice-pill.is-speaking {
  border-color: var(--accent, #2563eb);
}
.cc-voice-bars {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  height: 14px;
}
.cc-voice-bars i {
  display: block;
  width: 2.5px;
  height: 14px;
  border-radius: 999px;
  background: var(--accent, #2563eb);
  transform-origin: center;
  transition: transform 80ms linear;
}
.cc-voice-time {
  font-variant-numeric: tabular-nums;
  font-size: 11.5px;
  color: var(--text-secondary);
}
.cc-voice-busy-tag {
  font-size: 11px;
  color: var(--text-3);
  line-height: 1.3;
  white-space: nowrap;
}
.cc-voice-pill-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border: 0;
  border-radius: 999px;
  background: var(--bg-hover);
  color: var(--text-primary);
  cursor: pointer;
}
.cc-voice-pill-btn.is-done {
  background: var(--accent, #2563eb);
  color: #ffffff;
}
</style>
