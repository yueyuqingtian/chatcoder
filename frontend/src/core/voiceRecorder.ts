/**
 * plan-r0108-2：浏览器/Electron 通用 16kHz 单声道 PCM WAV 录音器。
 * 采集原始 PCM 避免 webm/opus 转码依赖，直接交给 Rust 本地 sherpa-onnx / System.Speech / 云端 STT 识别，
 * 同时通过 AnalyserNode 实时输出 5 柱声波强度供输入框流畅动画渲染。
 */

export interface VoiceRecorderCallbacks {
  onLevels?: (bars: number[]) => void;
  onElapsed?: (seconds: number) => void;
  onMaxReached?: () => void;
}

export interface VoiceRecorderSession {
  stop: () => Promise<string>;
  cancel: () => void;
}

const MAX_RECORD_SECONDS = 120;

function encodeWav16kBase64(chunks: Float32Array[], sampleRate: number): string {
  let total = 0;
  for (const c of chunks) total += c.length;
  if (total === 0) return "";
  const ratio = sampleRate / 16000;
  const outLen = Math.max(1, Math.floor(total / ratio));
  const merged = new Float32Array(total);
  let offset = 0;
  for (const c of chunks) {
    merged.set(c, offset);
    offset += c.length;
  }
  const buf = new ArrayBuffer(44 + outLen * 2);
  const dv = new DataView(buf);
  const writeStr = (pos: number, str: string) => {
    for (let i = 0; i < str.length; i++) dv.setUint8(pos + i, str.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  dv.setUint32(4, 36 + outLen * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  dv.setUint32(16, 16, true);
  dv.setUint16(20, 1, true); // PCM
  dv.setUint16(22, 1, true); // Mono
  dv.setUint32(24, 16000, true);
  dv.setUint32(28, 32000, true);
  dv.setUint16(32, 2, true);
  dv.setUint16(34, 16, true);
  writeStr(36, "data");
  dv.setUint32(40, outLen * 2, true);
  for (let i = 0; i < outLen; i++) {
    const idx = Math.min(total - 1, Math.floor(i * ratio));
    const sample = Math.max(-1, Math.min(1, merged[idx]));
    dv.setInt16(44 + i * 2, sample < 0 ? sample * 0x8000 : sample * 0x7fff, true);
  }
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return btoa(bin);
}

export async function startVoiceRecorder(callbacks: VoiceRecorderCallbacks = {}): Promise<VoiceRecorderSession> {
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("当前环境不支持麦克风录音");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new AudioCtx();
  const source = ctx.createMediaStreamSource(stream);
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 64;
  const processor = ctx.createScriptProcessor(4096, 1, 1);
  const chunks: Float32Array[] = [];
  let finished = false;
  let rafId = 0;
  const startedAt = Date.now();

  processor.onaudioprocess = (ev) => {
    if (finished) return;
    chunks.push(new Float32Array(ev.inputBuffer.getChannelData(0)));
  };
  source.connect(analyser);
  analyser.connect(processor);
  processor.connect(ctx.destination);

  const freq = new Uint8Array(analyser.frequencyBinCount);
  const tickLevels = () => {
    if (finished) return;
    analyser.getByteFrequencyData(freq);
    const bars = [1, 3, 5, 8, 12].map((bin) => Math.max(0.18, Math.min(1, (freq[bin] ?? 0) / 210)));
    callbacks.onLevels?.(bars);
    rafId = window.requestAnimationFrame(tickLevels);
  };
  tickLevels();

  const timer = window.setInterval(() => {
    if (finished) return;
    const sec = Math.floor((Date.now() - startedAt) / 1000);
    callbacks.onElapsed?.(sec);
    if (sec >= MAX_RECORD_SECONDS) {
      callbacks.onMaxReached?.();
    }
  }, 250);

  function release() {
    if (finished) return;
    finished = true;
    window.cancelAnimationFrame(rafId);
    window.clearInterval(timer);
    try { processor.disconnect(); } catch {}
    try { analyser.disconnect(); } catch {}
    try { source.disconnect(); } catch {}
    try { void ctx.close(); } catch {}
    try { stream.getTracks().forEach((t) => t.stop()); } catch {}
  }

  return {
    async stop() {
      const sr = ctx.sampleRate || 16000;
      release();
      return encodeWav16kBase64(chunks, sr);
    },
    cancel() {
      chunks.length = 0;
      release();
    },
  };
}

export interface ContinuousVoiceCallbacks {
  signal?: AbortSignal;
  silenceEndpointMs?: number;
  vadSensitivity?: number;
  onLevels?: (bars: number[]) => void;
  onElapsed?: (seconds: number) => void;
  onSpeaking?: (speaking: boolean) => void;
  onUtterance: (wavBase64: string) => void;
}

export interface ContinuousVoiceSession {
  flushAndStop: () => void;
  cancel: () => void;
}

/**
 * plan-r0108-5：输入框连续实时语音听写（自适应底噪 VAD + 320ms 前置防吞字缓冲 + 静音自动断句回调），
 * 说完一句即刻转成灰色预览，点击 ✓ 时统一刷出尾音并交由大模型极速校对错字后转黑落稿。
 */
export async function startContinuousVoiceRecorder(
  callbacks: ContinuousVoiceCallbacks,
): Promise<ContinuousVoiceSession> {
  const signal = callbacks.signal;
  signal?.throwIfAborted();
  if (typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    throw new Error("当前环境不支持麦克风录音");
  }
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
  });
  let startupContext: AudioContext | undefined;
  try {
    signal?.throwIfAborted();
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = startupContext = new AudioCtx();
    const sampleRate = ctx.sampleRate || 16000;
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 64;
    const processor = ctx.createScriptProcessor(2048, 1, 1);
    const chunkMs = (2048 / sampleRate) * 1000;
    const maxPreChunks = Math.max(2, Math.round(320 / chunkMs));
    const endpointMs = Math.max(300, Math.min(1800, Number(callbacks.silenceEndpointMs) || 450));
    const sens = Math.max(1, Math.min(5, Number(callbacks.vadSensitivity) || 3));
    const baseMin = [0.042, 0.032, 0.023, 0.017, 0.012][sens - 1];
    const mult = [3.6, 3.0, 2.5, 2.1, 1.8][sens - 1];

    let finished = false;
    let inSpeech = false;
    let speechMs = 0;
    let silenceMs = 0;
    let noiseFloor = 0.008;
    let preRoll: Float32Array[] = [];
    let speechChunks: Float32Array[] = [];
    let rafId = 0;
    const startedAt = Date.now();

    function emitSegment() {
      const seg = speechChunks;
      const ms = speechMs;
      speechChunks = [];
      inSpeech = false;
      speechMs = 0;
      silenceMs = 0;
      callbacks.onSpeaking?.(false);
      if (!seg.length || ms < 220) return;
      const b64 = encodeWav16kBase64(seg, sampleRate);
      if (b64) callbacks.onUtterance(b64);
    }

    processor.onaudioprocess = (ev) => {
      if (finished) return;
      const copy = new Float32Array(ev.inputBuffer.getChannelData(0));
      let sum = 0;
      for (let i = 0; i < copy.length; i++) sum += copy[i] * copy[i];
      const rms = Math.sqrt(sum / copy.length);
      const thr = Math.max(baseMin, noiseFloor * mult);
      if (rms >= thr) {
        if (!inSpeech) {
          inSpeech = true;
          speechMs = chunkMs;
          silenceMs = 0;
          speechChunks = preRoll.slice();
          preRoll = [];
          callbacks.onSpeaking?.(true);
        } else {
          speechMs += chunkMs;
          silenceMs = 0;
        }
        speechChunks.push(copy);
        if (speechMs >= 25000) emitSegment();
      } else {
        noiseFloor = noiseFloor * 0.94 + Math.min(rms, 0.03) * 0.06;
        if (inSpeech) {
          speechChunks.push(copy);
          silenceMs += chunkMs;
          if (silenceMs >= endpointMs) emitSegment();
        } else {
          preRoll.push(copy);
          if (preRoll.length > maxPreChunks) preRoll.shift();
        }
      }
    };
    source.connect(analyser);
    analyser.connect(processor);
    processor.connect(ctx.destination);

    const freq = new Uint8Array(analyser.frequencyBinCount);
    const tickLevels = () => {
      if (finished) return;
      analyser.getByteFrequencyData(freq);
      const bars = [1, 3, 5, 8, 12].map((bin) => Math.max(0.18, Math.min(1, (freq[bin] ?? 0) / 210)));
      callbacks.onLevels?.(bars);
      rafId = window.requestAnimationFrame(tickLevels);
    };
    tickLevels();

    const timer = window.setInterval(() => {
      if (finished) return;
      callbacks.onElapsed?.(Math.floor((Date.now() - startedAt) / 1000));
    }, 250);

    function release() {
      if (finished) return;
      finished = true;
      window.cancelAnimationFrame(rafId);
      window.clearInterval(timer);
      try { processor.disconnect(); } catch {}
      try { analyser.disconnect(); } catch {}
      try { source.disconnect(); } catch {}
      try { void ctx.close(); } catch {}
      try { stream.getTracks().forEach((t) => t.stop()); } catch {}
    }

    return {
      flushAndStop() {
        if (inSpeech) emitSegment();
        release();
      },
      cancel() {
        speechChunks = [];
        preRoll = [];
        inSpeech = false;
        release();
      },
    };
  } catch (e) {
    try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    try {
      if (startupContext && startupContext.state !== "closed") void startupContext.close().catch(() => {});
    } catch { /* ignore */ }
    throw e;
  }
}
