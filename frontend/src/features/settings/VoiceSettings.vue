<script setup lang="ts">
/**
 * plan-r0108-4：一级「语音」设置页。
 * 统一管理：电脑操控免点击电话式实时对话、VAD 停顿与灵敏度、双向 TTS 语音播报与音色语速、
 * 三档轻量本地神经 STT 模型下载/暂停/继续/取消/启用/删除，以及云端 OpenAI 兼容转写端点。
 */
import { computed, onBeforeUnmount, onMounted, ref } from "vue";
import { NButton, NCollapseTransition, NInput, NSelect, NSlider, NSwitch, NTooltip } from "naive-ui";
import PreferenceHead from "../../design/atoms/PreferenceHead.vue";
import GeneralRow from "./GeneralRow.vue";
import Glyph from "../../design/atoms/Glyph.vue";
import { GLYPHS } from "../../../../client/src/components/iconkit/glyphs";
import { api } from "../../../../client/src/api/client";
import { voiceApi, type VoiceModelTier, type VoiceSttStatus } from "../../core/voiceApi";
import { updateVoicePrefs, voicePrefs } from "../../core/voicePrefs";
import { listSpeechVoices, speakReply, stopSpeaking, ttsSpeaking } from "../../core/voiceTts";

const emit = defineEmits<{ (e: "notify", text: string): void }>();

const loading = ref(false);
const busy = ref(false);
const status = ref<VoiceSttStatus | null>(null);
const errMsg = ref("");
const voices = ref<Array<{ label: string; value: string }>>([]);
const refineModels = ref<Array<{ label: string; value: number }>>([
  { label: "跟随当前会话模型（默认推荐）", value: 0 },
]);
const cloudUrl = ref("");
const cloudModel = ref("whisper-1");
const cloudKey = ref("");
const saveTip = ref("");
let pollTimer = 0;
let cloudTimer = 0;

const p = computed(() => voicePrefs.value);
const overlayLineOptions = [
  { label: "仅 1 行", value: 1 },
  { label: "最多 2 行", value: 2 },
];
const overlayDurationOptions = [
  { label: "一直显示", value: 0 },
  { label: "3 秒", value: 3 },
  { label: "5 秒（推荐）", value: 5 },
  { label: "8 秒", value: 8 },
  { label: "15 秒", value: 15 },
];
const downloading = computed(() => !!status.value?.download?.active);
const paused = computed(() => !downloading.value && !!status.value?.download?.paused && !!status.value?.download?.tier);
const downloadPct = computed(() => Math.max(0, Math.min(100, status.value?.download?.percent ?? status.value?.download?.pct ?? 0)));

const activeEngineLabel = computed(() => {
  const act = status.value?.active;
  if (!act) return "未启用（点击麦克风或下方模型启用）";
  if (act === "system") return "系统内置语音（免下载）";
  if (act === "cloud") return "云端转写 API";
  const hit = status.value?.tiers.find((t) => t.id === act);
  return hit ? tierTitle(hit) : act;
});

function tierTitle(t: VoiceModelTier) { return t.name || t.label || t.id; }
function tierDesc(t: VoiceModelTier) { return t.tagline || t.desc || ""; }
function formatSpeed(bps?: number) {
  if (!bps || bps <= 0) return "";
  return bps >= 1048576 ? ` · ${(bps / 1048576).toFixed(1)} MB/s` : ` · ${Math.max(1, Math.round(bps / 1024))} KB/s`;
}
const downloadText = computed(() => {
  const d = status.value?.download;
  if (!d?.active && !d?.paused) return "";
  const got = ((d.downloaded_bytes ?? d.downloaded ?? 0) / 1048576).toFixed(1);
  const tot = d.total_bytes ?? d.total ?? 0;
  const total = tot > 0 ? ` / ${(tot / 1048576).toFixed(1)} MB` : " MB";
  return `${d.stage || (d.paused ? "已暂停" : "正在下载")} · ${downloadPct.value}%（${got}${total}）${d.active ? formatSpeed(d.speed_bps) : ""}`;
});

function refreshVoices() {
  const list = listSpeechVoices();
  voices.value = [
    { label: "自动选择（推荐自然中文人声）", value: "" },
    ...list.map((v) => ({ label: `${v.name} (${v.lang})`, value: v.name })),
  ];
}

function stopPoll() {
  if (pollTimer) { window.clearInterval(pollTimer); pollTimer = 0; }
}

async function refresh(silent = false) {
  if (!silent) loading.value = true;
  try {
    const data = await voiceApi.status();
    const wasDown = !!status.value?.download?.active;
    status.value = data;
    if (!cloudUrl.value && data.cloud_url) cloudUrl.value = data.cloud_url;
    if (data.cloud_model && cloudModel.value === "whisper-1") cloudModel.value = data.cloud_model;
    if (data.download?.error) errMsg.value = data.download.error;
    if (data.download?.active) {
      if (!pollTimer) pollTimer = window.setInterval(() => void refresh(true), 600);
    } else {
      stopPoll();
      if (wasDown && !data.download?.error && data.ready) {
        emit("notify", "语音模型已就绪并自动启用");
      }
    }
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "无法读取语音引擎状态";
  } finally {
    loading.value = false;
  }
}

async function startOrResume(tier: string) {
  busy.value = true;
  errMsg.value = "";
  try {
    status.value = await voiceApi.startDownload(tier);
    if (!pollTimer) pollTimer = window.setInterval(() => void refresh(true), 600);
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "启动下载失败";
  } finally {
    busy.value = false;
  }
}

async function stopDownload(mode: "pause" | "cancel") {
  busy.value = true;
  try {
    status.value = await voiceApi.cancelDownload(mode);
    stopPoll();
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "操作失败";
  } finally {
    busy.value = false;
  }
}

async function selectEngine(active: string, extra?: { cloud_url?: string; cloud_key?: string; cloud_model?: string }) {
  busy.value = true;
  errMsg.value = "";
  try {
    status.value = await voiceApi.selectEngine({ active, ...extra });
    saveTip.value = "已保存";
    window.setTimeout(() => { if (saveTip.value === "已保存") saveTip.value = ""; }, 1800);
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "切换引擎失败";
  } finally {
    busy.value = false;
  }
}

async function removeTier(tier: string) {
  busy.value = true;
  errMsg.value = "";
  try {
    await voiceApi.removeModel(tier);
    await refresh(true);
    emit("notify", "已移除该本地语音模型");
  } catch (e) {
    errMsg.value = e instanceof Error ? e.message : "删除失败";
  } finally {
    busy.value = false;
  }
}

function scheduleSaveCloud() {
  window.clearTimeout(cloudTimer);
  cloudTimer = window.setTimeout(() => {
    if (!cloudUrl.value.trim()) return;
    void selectEngine(status.value?.active === "cloud" ? "cloud" : (status.value?.active || "cloud"), {
      cloud_url: cloudUrl.value.trim(),
      cloud_key: cloudKey.value.trim(),
      cloud_model: cloudModel.value.trim() || "whisper-1",
    });
  }, 450);
}

function previewVoice() {
  if (ttsSpeaking.value) {
    stopSpeaking();
    return;
  }
  speakReply("你好，我是嗒嗒。电脑操控时你可以直接和我说话，不用点发送。", { force: true });
}

async function loadRefineModels() {
  try {
    const list = await api.listModels();
    const active = list.filter((m) => m.is_active !== false);
    refineModels.value = [
      { label: "跟随当前会话模型（默认推荐）", value: 0 },
      ...active.map((m) => ({
        label: m.provider ? `${m.name} · ${m.provider}` : m.name,
        value: m.id,
      })),
    ];
  } catch { /* 拉取失败保持默认跟随当前会话 */ }
}

async function onChangeRefineModel(id: number | string) {
  const num = Math.max(0, Number(id) || 0);
  updateVoicePrefs({ voiceRefineModelId: num });
  try {
    await voiceApi.selectEngine({ active: status.value?.active || "", refine_model_id: num });
    saveTip.value = "已保存";
    window.setTimeout(() => { if (saveTip.value === "已保存") saveTip.value = ""; }, 1800);
  } catch { /* 后端暂未就绪时本地配置仍生效 */ }
}

onMounted(() => {
  refreshVoices();
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.addEventListener("voiceschanged", refreshVoices);
  }
  void loadRefineModels();
  void refresh();
});

onBeforeUnmount(() => {
  stopPoll();
  window.clearTimeout(cloudTimer);
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.removeEventListener("voiceschanged", refreshVoices);
  }
});
</script>

<template>
  <div class="wb-voice pref-book">
    <div class="ui-page-cards">
      <div v-if="errMsg" class="ui-inline-error" role="alert">
        <span>{{ errMsg }}</span>
        <NButton size="small" quaternary @click="errMsg = ''">知道了</NButton>
      </div>

      <!-- 1. 电脑操控实时对话 -->
      <section class="ui-section">
        <PreferenceHead anchor="realtime" label="电脑操控实时对话" :en="false" />
        <div class="ui-card">
          <GeneralRow label="开启电脑操控实时对话" note="AI 开始操控电脑时自动打开麦克风，像打电话一样边操作边对话，无需点击发送按钮。按 Alt+V 可随时静音。">
            <NSwitch aria-label="开启电脑操控实时对话" :value="p.desktopVoiceCall" @update:value="v => updateVoicePrefs({ desktopVoiceCall: !!v })" />
          </GeneralRow>
          <GeneralRow label="说话自动打断播报" note="AI 语音汇报期间你只要开口说话，立即停止朗读并响应你的新指示（Barge-in）。">
            <NSwitch aria-label="说话自动打断播报" :value="p.bargeIn" @update:value="v => updateVoicePrefs({ bargeIn: !!v })" />
          </GeneralRow>
          <GeneralRow label="停顿自动发送时长" :note="`说完停顿 ${p.silenceEndpointMs} 毫秒后自动识别并发送给 AI（建议 650–900ms）。`">
            <div class="voice-slider-wrap">
              <NSlider :value="p.silenceEndpointMs" :min="400" :max="1800" :step="50" :tooltip="false" @update:value="v => updateVoicePrefs({ silenceEndpointMs: Number(v) })" />
              <span class="voice-slider-val">{{ p.silenceEndpointMs }}ms</span>
            </div>
          </GeneralRow>
          <GeneralRow label="人声检测灵敏度" :note="`当前等级 ${p.vadSensitivity} / 5。环境较吵可调低以减少误触发，轻声说话可调高。`">
            <div class="voice-slider-wrap">
              <NSlider :value="p.vadSensitivity" :min="1" :max="5" :step="1" :tooltip="false" @update:value="v => updateVoicePrefs({ vadSensitivity: Number(v) })" />
              <span class="voice-slider-val">{{ p.vadSensitivity }} 级</span>
            </div>
          </GeneralRow>
          <GeneralRow label="防视频 / 外放串音过滤" note="实时比对系统播放声与麦克风声，自动抑制扬声器外放视频/音乐的串音误录（戴耳机正常说话不受影响）。">
            <NSwitch aria-label="防视频外放串音过滤" :value="p.mediaBleedGuard" @update:value="v => updateVoicePrefs({ mediaBleedGuard: !!v })" />
          </GeneralRow>
          <GeneralRow label="外部播放音视频时暂停收音" note="严格模式：检测到其他软件正在播放声音且 AI 未在播报时暂停自动收音，彻底避免视频对话误触发。">
            <NSwitch aria-label="外部播放音视频时暂停收音" :value="p.pauseVoiceOnMedia" @update:value="v => updateVoicePrefs({ pauseVoiceOnMedia: !!v })" />
          </GeneralRow>
        </div>
      </section>

      <!-- 2. 屏幕顶部汇报文字 -->
      <section class="ui-section">
        <PreferenceHead anchor="overlay-text" label="屏幕汇报文字" :en="false" />
        <div class="ui-card">
          <GeneralRow label="显示行数" note="操控期间顶部无背景字幕只展示最新一句并覆盖历史文字，避免刷屏。">
            <NSelect class="voice-select" aria-label="屏幕汇报显示行数" :value="p.overlayTextLines" :options="overlayLineOptions" @update:value="v => updateVoicePrefs({ overlayTextLines: Number(v) === 1 ? 1 : 2 })" />
          </GeneralRow>
          <GeneralRow label="停留时长" note="选择「一直显示」将保留到下次汇报或操控结束；否则超时自动淡出隐藏。">
            <NSelect class="voice-select" aria-label="屏幕汇报停留时长" :value="p.overlayTextDurationSec" :options="overlayDurationOptions" @update:value="v => updateVoicePrefs({ overlayTextDurationSec: Number(v) })" />
          </GeneralRow>
        </div>
      </section>

      <!-- 2. 语音播报（TTS） -->
      <section class="ui-section">
        <PreferenceHead anchor="tts" label="语音播报" :en="false" />
        <div class="ui-card">
          <GeneralRow label="电脑操控时语音播报" note="操控期间 AI 的简短汇报与确认问题通过自然中文人声播报，不需一直盯着窗口。">
            <NSwitch aria-label="电脑操控时语音播报" :value="p.desktopTts" @update:value="v => updateVoicePrefs({ desktopTts: !!v })" />
          </GeneralRow>
          <GeneralRow label="常规对话自动朗读" note="普通聊天模式下每轮 AI 回复完成后自动朗读给用户。">
            <NSwitch aria-label="常规对话自动朗读" :value="p.ttsEnabled" @update:value="v => updateVoicePrefs({ ttsEnabled: !!v })" />
          </GeneralRow>
          <GeneralRow label="播报音色" note="调用系统内置神经中文语音（零额外下载、低延迟离线）。">
            <NSelect class="voice-select" aria-label="播报音色" :value="p.voiceName" :options="voices" @update:value="v => updateVoicePrefs({ voiceName: String(v || '') })" />
          </GeneralRow>
          <GeneralRow label="播报语速" :note="`当前语速 ${p.ttsRate.toFixed(2)}×。`">
            <div class="voice-control-group">
              <div class="voice-slider-wrap">
                <NSlider :value="p.ttsRate" :min="0.75" :max="1.5" :step="0.05" :tooltip="false" @update:value="v => updateVoicePrefs({ ttsRate: Number(v) })" />
                <span class="voice-slider-val">{{ p.ttsRate.toFixed(2) }}×</span>
              </div>
              <NButton size="small" @click="previewVoice">{{ ttsSpeaking ? "停止试听" : "试听" }}</NButton>
            </div>
          </GeneralRow>
        </div>
      </section>

      <!-- 3. 语音转文字（STT）模型与引擎 -->
      <section class="ui-section">
        <PreferenceHead anchor="stt" label="语音转文字模型" :en="false" />
        <div class="ui-card">
          <GeneralRow label="当前识别引擎" :note="`正在使用：${activeEngineLabel}。本地模型仅用于语音转文字，任务推理与看图操控始终使用会话大模型。`">
            <div class="voice-control-group">
              <span v-if="saveTip" class="voice-saved-tip">{{ saveTip }}</span>
              <NButton size="small" :loading="loading" @click="refresh()">刷新状态</NButton>
            </div>
          </GeneralRow>

          <GeneralRow label="识别后优先输出简体中文" note="自动将模型偶发输出的繁体口语归一化为简体中文。">
            <NSwitch aria-label="优先输出简体中文" :value="p.preferSimplified" @update:value="v => updateVoicePrefs({ preferSimplified: !!v })" />
          </GeneralRow>

          <GeneralRow label="识别后后台异步纠错（可选）" note="确认语音立即无延迟填入输入框，随后在后台静默修正同音错字与标点并无感替换，不卡顿不阻塞。">
            <NSwitch aria-label="识别后快速纠错" :value="p.voiceRefineEnabled" @update:value="v => updateVoicePrefs({ voiceRefineEnabled: !!v })" />
          </GeneralRow>

          <NCollapseTransition :show="p.voiceRefineEnabled">
            <GeneralRow label="纠错优化模型" note="可默认跟随当前会话模型，或单独指定一个响应更快的轻量模型。">
              <NSelect class="voice-select" aria-label="纠错优化模型" :value="p.voiceRefineModelId" :options="refineModels" filterable @update:value="onChangeRefineModel" />
            </GeneralRow>
          </NCollapseTransition>

          <GeneralRow label="系统内置基础语音（免下载）" note="使用 Windows 系统离线语音识别作为零体积兜底，中英混排准确度低于本地神经模型。">
            <NButton size="small" :type="status?.active === 'system' ? 'primary' : 'default'" :disabled="busy || !status?.system_available" @click="selectEngine('system')">
              {{ status?.active === "system" ? "使用中" : "启用" }}
            </NButton>
          </GeneralRow>

          <div v-if="downloading || paused" class="ui-card-row voice-dl-row">
            <div class="voice-dl-head">
              <span class="voice-dl-label">{{ downloadText }}</span>
              <div class="voice-control-group">
                <NButton v-if="downloading" size="tiny" :disabled="busy" @click="stopDownload('pause')">暂停</NButton>
                <NButton v-else-if="paused && status?.download?.tier" size="tiny" type="primary" :disabled="busy" @click="startOrResume(status.download.tier)">继续下载</NButton>
                <NButton size="tiny" quaternary :disabled="busy" @click="stopDownload('cancel')">取消</NButton>
              </div>
            </div>
            <div class="voice-dl-bar" role="progressbar" :aria-valuenow="downloadPct" aria-valuemin="0" aria-valuemax="100">
              <div class="voice-dl-fill" :style="{ width: `${downloadPct}%` }" />
            </div>
          </div>

          <div v-for="tier in (status?.tiers ?? [])" :key="tier.id" class="ui-card-row voice-tier-row">
            <div class="ui-card-row-info">
              <div class="ui-card-row-title voice-tier-title">
                <span>{{ tierTitle(tier) }}</span>
                <span v-if="tier.recommended" class="voice-pill is-rec">推荐</span>
                <span class="voice-pill">约 {{ tier.size_mb }} MB</span>
                <span v-if="tier.active" class="voice-pill is-active">使用中</span>
                <span v-else-if="tier.installed" class="voice-pill">已下载</span>
              </div>
              <div class="ui-card-row-desc">{{ tierDesc(tier) }}</div>
            </div>
            <div class="ui-card-row-control voice-control-group">
              <template v-if="tier.installed">
                <NButton size="small" :type="tier.active ? 'primary' : 'default'" :disabled="busy || tier.active" @click="selectEngine(tier.id)">
                  {{ tier.active ? "已启用" : "启用" }}
                </NButton>
                <NTooltip :delay="350">
                  <template #trigger>
                    <button type="button" class="btn btn-ghost btn-sm btn-icon-only" :disabled="busy" aria-label="删除本地模型" @click="removeTier(tier.id)">
                      <Glyph :path="GLYPHS.delete" :size="14" />
                    </button>
                  </template>
                  删除该本地模型文件
                </NTooltip>
              </template>
              <NButton v-else size="small" :type="tier.recommended ? 'primary' : 'default'" :disabled="busy || (downloading && status?.download?.tier !== tier.id)" @click="startOrResume(tier.id)">
                {{ paused && status?.download?.tier === tier.id ? "继续下载" : (downloading && status?.download?.tier === tier.id ? `${downloadPct}%` : "下载并启用") }}
              </NButton>
            </div>
          </div>
        </div>
      </section>

      <!-- 4. 云端 OpenAI 兼容转写端点 -->
      <section class="ui-section">
        <PreferenceHead anchor="cloud-stt" label="云端语音转写（可选）" :en="false" />
        <div class="ui-card">
          <GeneralRow label="启用云端转写 API" note="填写任意 OpenAI 兼容的 /audio/transcriptions 服务地址后修改即保存。">
            <NButton size="small" :type="status?.active === 'cloud' ? 'primary' : 'default'" :disabled="busy || !cloudUrl.trim()" @click="selectEngine('cloud', { cloud_url: cloudUrl.trim(), cloud_key: cloudKey.trim(), cloud_model: cloudModel.trim() || 'whisper-1' })">
              {{ status?.active === "cloud" ? "使用中" : "切换到云端" }}
            </NButton>
          </GeneralRow>
          <GeneralRow label="接口地址（Base URL）" note="示例：https://api.openai.com/v1">
            <NInput v-model:value="cloudUrl" class="voice-input" placeholder="https://api.openai.com/v1" @update:value="scheduleSaveCloud" />
          </GeneralRow>
          <GeneralRow label="模型名称" note="默认 whisper-1，也可填硅基流动或自建服务模型名。">
            <NInput v-model:value="cloudModel" class="voice-input" placeholder="whisper-1" @update:value="scheduleSaveCloud" />
          </GeneralRow>
          <NCollapseTransition :show="true">
            <GeneralRow label="API Key" note="仅保存在本机配置中，留空表示沿用已保存密钥或无鉴权服务。">
              <NInput v-model:value="cloudKey" class="voice-input" type="password" show-password-on="click" placeholder="sk-..." @update:value="scheduleSaveCloud" />
            </GeneralRow>
          </NCollapseTransition>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.wb-voice { min-width: 0; line-height: 1.55; color: var(--text-1); }
.ui-inline-error {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 10px 14px; border-radius: var(--r-md); border: 1px solid color-mix(in srgb, var(--error) 35%, transparent);
  background: color-mix(in srgb, var(--error) 8%, var(--bg-panel)); color: var(--error); font-size: var(--fs-sm, 12px);
}
.voice-control-group { display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.voice-slider-wrap { display: inline-flex; align-items: center; gap: 10px; width: 210px; max-width: 100%; }
.voice-slider-val { width: 52px; text-align: right; font-size: 12px; color: var(--text-2); font-variant-numeric: tabular-nums; flex: none; }
.voice-select { width: 248px; max-width: 100%; }
.voice-input { width: 268px; max-width: 100%; }
.voice-saved-tip { font-size: 12px; color: var(--accent); }
.voice-tier-title { display: inline-flex; align-items: center; flex-wrap: wrap; gap: 6px; }
.voice-pill {
  font-size: 11px; font-weight: 500; line-height: 1.3; padding: 1px 7px; border-radius: 999px;
  background: var(--bg-hover); color: var(--text-2); border: 1px solid var(--border);
}
.voice-pill.is-rec { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 42%, transparent); background: color-mix(in srgb, var(--accent) 10%, transparent); }
.voice-pill.is-active { color: #16a34a; border-color: color-mix(in srgb, #16a34a 40%, transparent); background: color-mix(in srgb, #16a34a 10%, transparent); }
.voice-dl-row { flex-direction: column; align-items: stretch; gap: 8px; }
.voice-dl-head { display: flex; align-items: center; justify-content: space-between; gap: 10px; flex-wrap: wrap; }
.voice-dl-label { font-size: 12px; color: var(--text-2); font-variant-numeric: tabular-nums; }
.voice-dl-bar { width: 100%; height: 6px; border-radius: 999px; background: var(--bg-hover); overflow: hidden; }
.voice-dl-fill { height: 100%; border-radius: 999px; background: var(--accent); transition: width 180ms ease; }
</style>
