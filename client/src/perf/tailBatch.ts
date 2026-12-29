/** 仅静态正文使用。先提交同批所有子树，再向所属虚拟器发出一次测量通知。
 * 不扫描全局文档，没有常驻 MutationObserver，回收根后陈旧的微任务自动失效。 */
const listeners = new WeakMap<Element, { flush: () => void; pending: boolean }>();

export function observeTailBatch(root: Element, flush: () => void): () => void {
  const entry = { flush, pending: false };
  listeners.set(root, entry);
  return () => {
    if (listeners.get(root) === entry) listeners.delete(root);
  };
}

export function notifyTailBatch(body: Element): void {
  const root = body.closest(".message-flow");
  if (!root) return;
  const entry = listeners.get(root);
  if (!entry || entry.pending) return;
  entry.pending = true;
  queueMicrotask(() => {
    entry.pending = false;
    if (listeners.get(root) === entry) entry.flush();
  });
}
