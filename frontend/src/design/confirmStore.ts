/** 全局确认弹窗状态（替代原生 window.confirm，保持非阻塞与设计语言统一）。 */
import { shallowRef } from "vue";

export interface ConfirmOptions {
  title?: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  danger?: boolean;
  /** 异步确认回调：返回 Promise 期间自动锁定按钮、遮罩与 Esc，防止重复提交。 */
  onConfirm?: () => void | Promise<unknown>;
  busyLabel?: string;
  returnFocusRef?: HTMLElement | null;
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (accepted: boolean) => void;
}

export const activeConfirm = shallowRef<PendingConfirm | null>(null);
export const confirmBusy = shallowRef(false);

export function confirmDialog(options: ConfirmOptions | string): Promise<boolean> {
  if (activeConfirm.value) {
    activeConfirm.value.resolve(false);
    activeConfirm.value = null;
  }
  confirmBusy.value = false;
  const normalized: ConfirmOptions = typeof options === "string" ? { message: options } : options;
  const returnFocusRef = normalized.returnFocusRef ?? (typeof document !== "undefined" ? (document.activeElement as HTMLElement | null) : null);
  return new Promise<boolean>((resolve) => {
    activeConfirm.value = {
      title: normalized.title || (normalized.danger ? "确认操作" : "请确认"),
      message: normalized.message,
      confirmText: normalized.confirmText || (normalized.danger ? "确认删除" : "确认"),
      cancelText: normalized.cancelText || "取消",
      danger: normalized.danger,
      onConfirm: normalized.onConfirm,
      busyLabel: normalized.busyLabel,
      returnFocusRef,
      resolve,
    };
  });
}

export function resolveConfirm(accepted: boolean) {
  const cur = activeConfirm.value;
  if (!cur) return;
  if (confirmBusy.value) return;
  if (accepted && cur.onConfirm) {
    confirmBusy.value = true;
    Promise.resolve()
      .then(() => cur.onConfirm!())
      .then(
        () => {
          confirmBusy.value = false;
          activeConfirm.value = null;
          cur.resolve(true);
          cur.returnFocusRef?.focus?.();
        },
        () => {
          confirmBusy.value = false;
        },
      );
    return;
  }
  activeConfirm.value = null;
  cur.resolve(accepted);
  cur.returnFocusRef?.focus?.();
}
