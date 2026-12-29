/**
 * plan-r0108-13：160ms 真流式语音采集与 WebSocket 客户端（对齐 open-skydive AudioWorklet + X-ASR 流式链路）。
 * - 连接后端 `/ws/audio/stream`；若服务端已激活流式模型（如 X-ASR 160ms Zipformer），走 AudioWorklet
 *   实时 16kHz 抗混叠线性插值降采样并每 160ms（2560 samples）推 PCM16 二进制帧，边说边出灰色实时预览。
 * - 若服务端当前为离线模型（SenseVoice / Whisper / SAPI）或通道不可用，立即返回 null 无缝回退到常驻离线录音链路。
 */
import { DEV_API_PORT } from "../../../client/src/api/client.transport";

export interface StreamingVoiceCallbacks {
  signal?: AbortSignal;
  language: string;
  onLevels?: (bars: number[]) => void;
  onElapsed?: (seconds: number) => void;
  onSpeaking?: (speaking: boolean) => void;
  onPartial: (text: string) => void;
  onFinal: (text: string) => void;
  onError?: (message: string) => void;
}

export interface StreamingVoiceSession {
  flushAndStop: () => Promise<void>;
  cancel: () => void;
}

const TARGET_RATE = 16000;
const FRAME_SAMPLES = 2560; // 160ms @ 16kHz

const WORKLET_CODE = `
class Pcm16StreamProcessor extends AudioWorkletProcessor {
  constructor(options) {
    super();
    this.ratio = (sampleRate || 48000) / ${TARGET_RATE};
    this.pos = 0;
    this.buf = new Int16Array(${FRAME_SAMPLES});
    this.fill = 0;
    this.prev = 0;
  }
  process(inputs) {
    const ch = inputs[0] && inputs[0][0];
    if (!ch || !ch.length) return true;
    let sum = 0;
    for (let i = 0; i < ch.length; i++) sum += ch[i] * ch[i];
    const rms = Math.sqrt(sum / ch.length);
    while (this.pos < ch.length) {
      const i0 = Math.floor(this.pos);
      const frac = this.pos - i0;
      const s0 = i0 >= 0 ? ch[i0] : this.prev;
      const s1 = i0 + 1 < ch.length ? ch[i0 + 1] : s0;
      const v = Math.max(-1, Math.min(1, s0 + (s1 - s0) * frac));
      this.buf[this.fill++] = v < 0 ? (v * 0x8000) | 0 : (v * 0x7fff) | 0;
      if (this.fill >= ${FRAME_SAMPLES}) {
        const out = this.buf.slice(0);
        this.port.postMessage({ pcm: out.buffer, rms }, [out.buffer]);
        this.fill = 0;
      }
      this.pos += this.ratio;
    }
    this.prev = ch[ch.length - 1];
    this.pos -= ch.length;
    return true;
  }
}
registerProcessor("cc-pcm16-stream", Pcm16StreamProcessor);
`;

async function resolveAudioStreamWsUrl(language: string): Promise<string> {
  const win = typeof window !== "undefined" ? (window as Window & { chatcoderAPI?: { getBackendPort?: () => Promise<number> } }) : undefined;
  const query = `lang=${encodeURIComponent(language)}`;
  if (win?.chatcoderAPI?.getBackendPort) {
    const port = await win.chatcoderAPI.getBackendPort().catch(() => 12973);
    const safePort = Number.isFinite(port) && port > 0 ? port : 12973;
    return `ws://127.0.0.1:${safePort}/ws/audio/stream?${query}`;
  }
  const env = (import.meta as { env?: { DEV?: boolean } }).env;
  if (env?.DEV) return `ws://127.0.0.1:${DEV_API_PORT}/ws/audio/stream?${query}`;
  const proto = typeof location !== "undefined" && location.protocol === "https:" ? "wss:" : "ws:";
  const host = typeof location !== "undefined" ? location.host : `127.0.0.1:${DEV_API_PORT}`;
  return `${proto}//${host}/ws/audio/stream?${query}`;
}

function openReadySocket(url: string, timeoutMs = 900, signal?: AbortSignal): Promise<WebSocket | null> {
  if (signal?.aborted) return Promise.resolve(null);
  return new Promise((resolve) => {
    let settled = false;
    const done = (sock: WebSocket | null) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(sock);
    };
    let ws: WebSocket;
    try {
      ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
    } catch {
      resolve(null);
      return;
    }
    const timer = window.setTimeout(() => {
      try { ws.close(); } catch { /* ignore */ }
      done(null);
    }, timeoutMs);
    const onAbort = () => {
      try { ws.close(); } catch { /* ignore */ }
      done(null);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data) as { type?: string; streaming?: boolean };
        if (msg.type === "ready") {
          if (msg.streaming) {
            done(ws);
          } else {
            try { ws.close(); } catch { /* ignore */ }
            done(null);
          }
        }
      } catch {
        try { ws.close(); } catch { /* ignore */ }
        done(null);
      }
    };
    ws.onerror = () => {
      try { ws.close(); } catch { /* ignore */ }
      done(null);
    };
    ws.onclose = () => done(null);
  });
}

function downsampleChunkToPcm16(input: Float32Array, sampleRate: number): ArrayBuffer {
  const ratio = sampleRate / TARGET_RATE;
  const outLen = Math.max(1, Math.floor(input.length / ratio));
  const out = new Int16Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const i0 = Math.min(input.length - 1, Math.floor(pos));
    const i1 = Math.min(input.length - 1, i0 + 1);
    const frac = pos - i0;
    const v = Math.max(-1, Math.min(1, input[i0] + (input[i1] - input[i0]) * frac));
    out[i] = v < 0 ? (v * 0x8000) | 0 : (v * 0x7fff) | 0;
  }
  return out.buffer;
}

export async function tryStartStreamingVoiceSession(
  callbacks: StreamingVoiceCallbacks,
): Promise<StreamingVoiceSession | null> {
  const signal = callbacks.signal;
  signal?.throwIfAborted();
  if (typeof WebSocket === "undefined" || typeof navigator === "undefined" || !navigator.mediaDevices?.getUserMedia) {
    return null;
  }
  const url = await resolveAudioStreamWsUrl(callbacks.language);
  signal?.throwIfAborted();
  const ws = await openReadySocket(url, 900, signal);
  if (!ws) {
    signal?.throwIfAborted();
    return null;
  }

  let startupStream: MediaStream | undefined;
  let startupContext: AudioContext | undefined;
  let blobUrl: string | null = null;
  const abortStartup = () => {
    try { ws.close(); } catch { /* ignore */ }
    try { startupStream?.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    try {
      if (startupContext && startupContext.state !== "closed") void startupContext.close().catch(() => {});
    } catch { /* ignore */ }
    if (blobUrl) {
      URL.revokeObjectURL(blobUrl);
      blobUrl = null;
    }
  };
  signal?.addEventListener("abort", abortStartup, { once: true });
  try {
    signal?.throwIfAborted();
    const stream = startupStream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    signal?.throwIfAborted();

    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const ctx = startupContext = new AudioCtx();
    const source = ctx.createMediaStreamSource(stream);
    const analyser = ctx.createAnalyser();
    analyser.fftSize = 64;

    let finished = false;
    let rafId = 0;
    let workletNode: AudioWorkletNode | null = null;
    let scriptNode: ScriptProcessorNode | null = null;
    let finalResolve: (() => void) | null = null;
    const startedAt = Date.now();

    const sendPcm = (buf: ArrayBuffer, rms: number) => {
      if (finished || signal?.aborted || ws.readyState !== WebSocket.OPEN) return;
      callbacks.onSpeaking?.(rms >= 0.015);
      try { ws.send(buf); } catch { /* ignore */ }
    };

    ws.onmessage = (ev) => {
      if (typeof ev.data !== "string") return;
      try {
        const msg = JSON.parse(ev.data) as { type?: string; text?: string; message?: string };
        if (msg.type === "partial") {
          callbacks.onPartial(String(msg.text || ""));
        } else if (msg.type === "final") {
          const text = String(msg.text || "").trim();
          if (text) callbacks.onFinal(text);
          else callbacks.onPartial("");
          if (finalResolve) {
            const resolve = finalResolve;
            finalResolve = null;
            resolve();
          }
        } else if (msg.type === "error" && msg.message) {
          callbacks.onError?.(msg.message);
        }
      } catch { /* ignore malformed frame */ }
    };

    ws.onclose = () => {
      if (finalResolve) {
        const resolve = finalResolve;
        finalResolve = null;
        resolve();
      }
    };

    // 优先走独立音频线程 AudioWorklet（零主线程卡顿）；受限环境自动降级为 ScriptProcessor。
    let attachedWorklet = false;
    if (ctx.audioWorklet && typeof Blob !== "undefined" && typeof URL !== "undefined") {
      try {
        blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
        await ctx.audioWorklet.addModule(blobUrl);
        signal?.throwIfAborted();
        workletNode = new AudioWorkletNode(ctx, "cc-pcm16-stream");
        workletNode.port.onmessage = (ev: MessageEvent<{ pcm: ArrayBuffer; rms: number }>) => {
          if (ev.data?.pcm) sendPcm(ev.data.pcm, ev.data.rms ?? 0);
        };
        source.connect(analyser);
        analyser.connect(workletNode);
        workletNode.connect(ctx.destination);
        attachedWorklet = true;
      } catch {
        if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
        workletNode = null;
      }
    }
    signal?.throwIfAborted();
    if (!attachedWorklet) {
      scriptNode = ctx.createScriptProcessor(2048, 1, 1);
      scriptNode.onaudioprocess = (ev) => {
        if (finished) return;
        const ch = ev.inputBuffer.getChannelData(0);
        let s = 0;
        for (let i = 0; i < ch.length; i++) s += ch[i] * ch[i];
        sendPcm(downsampleChunkToPcm16(ch, ctx.sampleRate || 16000), Math.sqrt(s / ch.length));
      };
      source.connect(analyser);
      analyser.connect(scriptNode);
      scriptNode.connect(ctx.destination);
    }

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

    function releaseAudio() {
      if (finished) return;
      finished = true;
      window.cancelAnimationFrame(rafId);
      window.clearInterval(timer);
      callbacks.onSpeaking?.(false);
      try { workletNode?.disconnect(); } catch { /* ignore */ }
      try { scriptNode?.disconnect(); } catch { /* ignore */ }
      try { analyser.disconnect(); } catch { /* ignore */ }
      try { source.disconnect(); } catch { /* ignore */ }
      if (blobUrl) { URL.revokeObjectURL(blobUrl); blobUrl = null; }
      try { void ctx.close(); } catch { /* ignore */ }
      try { stream.getTracks().forEach((t) => t.stop()); } catch { /* ignore */ }
    }

    return {
      async flushAndStop() {
        releaseAudio();
        if (ws.readyState === WebSocket.OPEN) {
          await new Promise<void>((resolve) => {
            const timeout = window.setTimeout(() => { finalResolve = null; resolve(); }, 1500);
            finalResolve = () => { window.clearTimeout(timeout); resolve(); };
            try { ws.send(JSON.stringify({ type: "end" })); } catch { window.clearTimeout(timeout); finalResolve = null; resolve(); }
          });
        }
        try { ws.close(); } catch { /* ignore */ }
      },
      cancel() {
        releaseAudio();
        const resolve = finalResolve;
        finalResolve = null;
        resolve?.();
        try { ws.close(); } catch { /* ignore */ }
      },
    };
  } catch (e) {
    abortStartup();
    throw e;
  } finally {
    signal?.removeEventListener("abort", abortStartup);
  }
}
