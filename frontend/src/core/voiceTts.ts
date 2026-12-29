import { computed, ref } from "vue";
import { updateVoicePrefs, voicePrefs } from "./voicePrefs";

/**
 * plan-r0108-2 / plan-r0108-4：双向语音播报（TTS）引擎。
 * 基于 Windows 11/10 内置 OneCore 神经中文语音（Xiaoxiao/Yunxi 等）通过 Web SpeechSynthesis 零体积播报，
 * 读取「设置 → 语音」中配置的音色、语速与自动播报开关，并在用户开口说话时即刻触发 Barge-in 打断。
 */

export const ttsEnabled = computed<boolean>(() => voicePrefs.value.ttsEnabled);
export const ttsSpeaking = ref<boolean>(false);

export function setTtsEnabled(enabled: boolean) {
  updateVoicePrefs({ ttsEnabled: enabled });
  if (!enabled) stopSpeaking();
}

export function listSpeechVoices(): SpeechSynthesisVoice[] {
  try {
    if (typeof window === "undefined" || !("speechSynthesis" in window)) return [];
    const voices = window.speechSynthesis.getVoices() || [];
    const zh = voices.filter((v) => /zh|cmn|yue/i.test(v.lang));
    return zh.length ? zh : voices.slice(0, 20);
  } catch {
    return [];
  }
}

export function stopSpeaking() {
  ttsSpeaking.value = false;
  try {
    if (typeof window !== "undefined" && "speechSynthesis" in window) {
      window.speechSynthesis.cancel();
    }
  } catch { /* ignore */ }
}

function cleanForSpeech(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, "，代码片段已显示在屏幕上，")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "链接")
    .replace(/^[#>*\-\s]+/gm, "")
    .replace(/[*_~]+/g, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 700);
}

function pickVoice(): SpeechSynthesisVoice | null {
  try {
    const voices = window.speechSynthesis.getVoices() || [];
    const chosen = voicePrefs.value.voiceName;
    if (chosen) {
      const exact = voices.find((v) => v.name === chosen);
      if (exact) return exact;
    }
    return (
      voices.find((v) => /zh/i.test(v.lang) && /Xiaoxiao|Yunxi|Natural|Neural/i.test(v.name)) ||
      voices.find((v) => /zh/i.test(v.lang)) ||
      null
    );
  } catch {
    return null;
  }
}

export function speakReply(text: string, opts?: { force?: boolean }) {
  if (!opts?.force && !ttsEnabled.value) return;
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return;
  const clean = cleanForSpeech(text);
  if (!clean) return;
  stopSpeaking();
  const utter = new SpeechSynthesisUtterance(clean);
  utter.lang = "zh-CN";
  utter.rate = voicePrefs.value.ttsRate || 1.08;
  const voice = pickVoice();
  if (voice) utter.voice = voice;
  utter.onstart = () => { ttsSpeaking.value = true; };
  utter.onend = () => { ttsSpeaking.value = false; };
  utter.onerror = () => { ttsSpeaking.value = false; };
  try {
    window.speechSynthesis.speak(utter);
  } catch {
    ttsSpeaking.value = false;
  }
}
