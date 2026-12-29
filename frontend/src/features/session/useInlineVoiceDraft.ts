import { nextTick, ref, type Ref } from "vue";

export type VoicePreviewStatus = "idle" | "listening" | "transcribing" | "refining";

export interface CaretAnchor {
  start: number;
  end: number;
}

interface CommittedSpan {
  start: number;
  raw: string;
  inserted: string;
}

/**
 * plan-r0108-13：统一输入框光标处内联语音草稿管理。
 * - 开始语音时锁定用户当前聚焦光标位置 [start, end]，不再一律追加到文本末尾；
 * - 录音/识别期间提供 prefix / interim / suffix 分片，供输入框内联灰字镜像层无缝渲染；
 * - 确认后精准写入原锚点并恢复光标聚焦；支持非阻塞后台纠错（仅当对应区间未被改动时无感替换）。
 */
export function useInlineVoiceDraft(opts: {
  getText: () => string;
  setText: (next: string) => void;
  getElement: () => HTMLTextAreaElement | HTMLInputElement | null | undefined;
}) {
  const voicePreview = ref("");
  const voiceStatus = ref<VoicePreviewStatus>("idle");
  const lastCaret = ref<CaretAnchor | null>(null);
  const lockedAnchor = ref<CaretAnchor | null>(null);
  let lastCommitted: CommittedSpan | null = null;

  function clampAnchor(raw: CaretAnchor | null, len: number): CaretAnchor {
    if (!raw) return { start: len, end: len };
    const start = Math.max(0, Math.min(len, raw.start));
    const end = Math.max(start, Math.min(len, raw.end));
    return { start, end };
  }

  function readElementCaret(): CaretAnchor | null {
    const el = opts.getElement();
    if (!el) return null;
    if (typeof el.selectionStart === "number" && typeof el.selectionEnd === "number") {
      return { start: el.selectionStart, end: el.selectionEnd };
    }
    return null;
  }

  function trackCaret() {
    if (voiceStatus.value !== "idle") return;
    const pos = readElementCaret();
    if (pos) lastCaret.value = pos;
  }

  function onVoicePreview(text: string, status: VoicePreviewStatus) {
    const wasIdle = voiceStatus.value === "idle";
    if (wasIdle && status !== "idle") {
      const len = opts.getText().length;
      const el = opts.getElement();
      const live = el && document.activeElement === el ? readElementCaret() : lastCaret.value;
      lockedAnchor.value = clampAnchor(live, len);
    }
    voicePreview.value = text;
    voiceStatus.value = status;
    if (status === "idle" && !text) {
      lockedAnchor.value = null;
    }
  }

  function smartJoin(before: string, mid: string, after: string): { inserted: string; next: string; caret: number } {
    const needLeadSpace = /[A-Za-z0-9]$/.test(before) && /^[A-Za-z0-9]/.test(mid);
    const needTailSpace = /[A-Za-z0-9]$/.test(mid) && /^[A-Za-z0-9]/.test(after);
    const inserted = `${needLeadSpace ? " " : ""}${mid}${needTailSpace ? " " : ""}`;
    const next = `${before}${inserted}${after}`;
    const caret = before.length + inserted.length - (needTailSpace ? 1 : 0);
    return { inserted, next, caret };
  }

  function commitVoice(text: string) {
    const clean = text.trim();
    if (!clean) {
      lockedAnchor.value = null;
      return;
    }
    const cur = opts.getText();
    const anchor = clampAnchor(lockedAnchor.value ?? lastCaret.value, cur.length);
    const before = cur.slice(0, anchor.start);
    const after = cur.slice(anchor.end);
    const { inserted, next, caret } = smartJoin(before, clean, after);
    lastCommitted = { start: before.length, raw: clean, inserted };
    lockedAnchor.value = null;
    voicePreview.value = "";
    voiceStatus.value = "idle";
    opts.setText(next);
    lastCaret.value = { start: caret, end: caret };
    void nextTick(() => {
      const el = opts.getElement();
      if (!el) return;
      try {
        el.focus({ preventScroll: true });
        el.setSelectionRange(caret, caret);
      } catch { /* ignore */ }
    });
  }

  function applyVoiceRefine(raw: string, refined: string) {
    const span = lastCommitted;
    const cleanRefined = refined.trim();
    if (!span || !cleanRefined || span.raw !== raw.trim()) return;
    const cur = opts.getText();
    if (cur.slice(span.start, span.start + span.inserted.length) !== span.inserted) return;
    const before = cur.slice(0, span.start);
    const after = cur.slice(span.start + span.inserted.length);
    const { inserted, next, caret } = smartJoin(before, cleanRefined, after);
    lastCommitted = null;
    const el = opts.getElement();
    const wasFocused = !!el && document.activeElement === el;
    const prevSel = wasFocused ? readElementCaret() : null;
    opts.setText(next);
    const delta = inserted.length - span.inserted.length;
    void nextTick(() => {
      const target = opts.getElement();
      if (!target || !wasFocused) return;
      const nextPos = prevSel && prevSel.start >= span.start + span.inserted.length
        ? Math.max(0, prevSel.start + delta)
        : caret;
      try {
        target.setSelectionRange(nextPos, nextPos);
        lastCaret.value = { start: nextPos, end: nextPos };
      } catch { /* ignore */ }
    });
  }

  return {
    voicePreview,
    voiceStatus,
    voiceAnchor: lockedAnchor as Ref<CaretAnchor | null>,
    trackCaret,
    onVoicePreview,
    commitVoice,
    applyVoiceRefine,
  };
}
