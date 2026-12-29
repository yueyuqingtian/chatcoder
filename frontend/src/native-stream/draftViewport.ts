import { onBeforeUnmount, onMounted, useTemplateRef } from "vue";

// plan-20261217-stream：长草稿折行后浏览器保留旧 scrollTop，光标虽在末行但整行会落在框外。
// 仅随已在末端的光标，绝不重写 value、选区或焦点；向上翻草稿、选中文本和组字时让浏览器接管。
export function useDraftViewport(inChat: () => boolean) {
  const stack = useTemplateRef<HTMLElement>("draftStack");
  let field: HTMLTextAreaElement | null = null;
  let observer: ResizeObserver | undefined;
  let frame = 0, lastWidth = 0, lastHeight = 0;
  let atEnd = true, composing = false;

  function rememberPosition() {
    if (!field || !inChat()) return;
    if (field.clientWidth !== lastWidth || field.clientHeight !== lastHeight) return;
    atEnd = field.scrollHeight - field.scrollTop - field.clientHeight < 12;
  }
  function update() {
    frame = 0;
    if (!field || !field.isConnected) return;
    lastWidth = field.clientWidth;
    lastHeight = field.clientHeight;
    if (!inChat() || document.activeElement !== field || composing || !atEnd) return;
    if (field.selectionStart !== field.value.length || field.selectionEnd !== field.value.length) return;
    if (field.scrollHeight - lastHeight > field.scrollTop + 1) field.scrollTop = field.scrollHeight;
  }
  function schedule() {
    if (!frame) frame = requestAnimationFrame(update);
  }
  function start() { composing = true; }
  function finish() { composing = false; schedule(); }
  onMounted(() => {
    field = stack.value?.querySelector("textarea") ?? null;
    if (!field) return;
    observer = new ResizeObserver(schedule);
    observer.observe(field);
    field.addEventListener("scroll", rememberPosition, { passive: true });
    field.addEventListener("compositionstart", start);
    field.addEventListener("compositionend", finish);
  });
  onBeforeUnmount(() => {
    cancelAnimationFrame(frame);
    observer?.disconnect();
    field?.removeEventListener("scroll", rememberPosition);
    field?.removeEventListener("compositionstart", start);
    field?.removeEventListener("compositionend", finish);
    field = null;
  });
}
