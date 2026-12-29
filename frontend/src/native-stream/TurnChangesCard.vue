<script lang="ts">
// plan-flow22-1 仅在同一轮对象仍被会话持有时记住展开，虚拟滚动回来不再改变行高。
const expandedTurns = new WeakMap<TurnOut, boolean>();
</script>
<script setup lang="ts">
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton, NCollapseTransition, NModal, NTooltip } from "naive-ui";
import { api } from "../../../client/src/api/client";
import { GLYPHS } from "../../../client/src/components/iconkit/glyphs";
import { fileGlyph } from "../../../client/src/plugins/fileGlyph";
import { renderBrandIcon } from "../design/brandIcons";
import { writeClipboardText } from "../core/clipboard";
import Glyph from "../design/atoms/Glyph.vue";
import { ChangedFiles, type FileActions, type FileView } from "../transcript-extras/Changes";
import { observeSavedToolCard } from "./savedToolEditView";
import type { MessageOut, TurnOut } from "@chatcoder/shared";
import type { NativeTranscriptModel } from "./types";
import type { SavedChanges } from "./turnChanges";

type OpenTarget = "explorer" | "idea" | "terminal" | "vscode";
const TARGET_LABEL: Record<OpenTarget, string> = {
  explorer: "资源管理器",
  idea: "IDEA",
  terminal: "终端",
  vscode: "VS Code",
};
const TARGET_GLYPH: Record<OpenTarget, string> = {
  explorer: GLYPHS.folderOpen,
  idea: GLYPHS.code,
  terminal: GLYPHS.terminal,
  vscode: GLYPHS.code,
};

function isAbsolutePath(p: string): boolean {
  return /^[A-Za-z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");
}
function toAbsPath(root: string, rel: string): string {
  const clean = rel.replace(/\\/g, "/");
  if (isAbsolutePath(clean)) return clean;
  if (!root) return clean;
  return `${root.replace(/\\/g, "/").replace(/\/+$/, "")}/${clean}`;
}
function parentDirPath(abs: string): string {
  const clean = abs.replace(/\\/g, "/").replace(/\/+$/, "");
  const i = clean.lastIndexOf("/");
  const dir = i > 0 ? clean.slice(0, i) : clean;
  return /^[A-Za-z]:$/.test(dir) ? `${dir}/` : dir;
}

const p = defineProps<{
  model: NativeTranscriptModel;
  turn: TurnOut;
  evidence: boolean;
  unrecorded: boolean;
  receipts: MessageOut[];
}>();

const value = shallowRef<SavedChanges | null>();
const open = ref(false);
const showAll = ref(false);
const retry = ref(0);
const failed = ref("");
const copiedKey = ref<string | null>(null);
const confirmOpen = ref(false);
const reverting = ref(false);
const revertError = ref("");
const latestChangeTurnId = ref<number | null>(null);
const revertLockLoaded = ref(false);

const owner = computed(() => p.model.turnChanges?.lease(p.turn)?.token);
const root = computed(() => p.model.projectPath ?? "");
let panel: ReturnType<typeof observeSavedToolCard>;
let copyTimer = 0;

function clearPanel() {
  panel?.dispose();
  panel = undefined;
  failed.value = "";
}
onBeforeUnmount(() => {
  clearPanel();
  window.clearTimeout(copyTimer);
});

watch(
  [open, showAll],
  () => {
    if (open.value) expandedTurns.set(p.turn, showAll.value);
    else expandedTurns.delete(p.turn);
    clearPanel();
  },
  { flush: "sync" },
);

watch(
  [() => p.turn, owner, retry, () => p.evidence],
  ([turn, lease], _previous, onCleanup) => {
    clearPanel();
    value.value = undefined;
    if (!_previous || _previous[0]?.id !== turn.id || _previous[0]?.session_id !== turn.session_id) {
      const all = expandedTurns.get(turn);
      open.value = all !== undefined;
      showAll.value = all ?? false;
    }
    const reader = p.model.turnChanges;
    if (!reader || !lease || (turn.has_write_records === false && !p.evidence)) return;
    const control = new AbortController();
    onCleanup(() => control.abort());
    void reader.read(turn, control.signal).then((res) => {
      if (!control.signal.aborted && lease === owner.value) {
        value.value = res;
        if (res?.files?.length) {
          void api
            .getRevertLock(turn.session_id)
            .then((lock) => {
              if (!control.signal.aborted && lease === owner.value) {
                latestChangeTurnId.value = lock?.latest_turn_id ?? null;
                revertLockLoaded.value = true;
              }
            })
            .catch(() => {
              if (!control.signal.aborted) revertLockLoaded.value = true;
            });
        }
      }
    });
  },
  { immediate: true },
);

// 增删行数直接取后端清单（对齐老版 list_turn_changes 的净变更差分）。
// 此前从本轮写盘回执的 change_stat 拼：同一文件多次写入就会被判为不可用，
// 于是表头总变更与每文件 +/- 一起消失。
const files = computed(() => (value.value?.files ?? []).map((f) => ({ ...f })));

const total = computed(() =>
  files.value.length && files.value.every((f) => f.additions !== null && f.deletions !== null)
    ? files.value.reduce((v, f) => ({ add: v.add + f.additions!, del: v.del + f.deletions! }), { add: 0, del: 0 })
    : null,
);

const canRevert = computed(() => latestChangeTurnId.value != null && latestChangeTurnId.value === p.turn.id);
const revertHint = computed(() =>
  canRevert.value ? "" : revertLockLoaded.value ? "请先撤销更晚轮次的改动" : "正在读取本会话的可撤销状态…",
);

async function openWith(target: OpenTarget, abs: string) {
  const targetPath = target === "terminal" ? parentDirPath(abs) : abs;
  if (!root.value && !isAbsolutePath(targetPath)) {
    failed.value = "项目目录不可用，请先确认工作区路径";
    return;
  }
  failed.value = "";
  const desktop = (window as unknown as { chatcoderAPI?: { showItemInFolder?: (p: string) => Promise<{ ok?: boolean; error?: string }>; openInApp?: (t: string, p: string) => Promise<{ ok?: boolean; error?: string }> } }).chatcoderAPI;
  try {
    if (!desktop) {
      const res = await api.openPathOnHost(targetPath, target);
      if (!res.ok) failed.value = `打开失败：${res.error ?? "未知原因"}`;
      return;
    }
    if (target === "explorer") {
      if (!desktop.showItemInFolder) {
        failed.value = "此客户端暂不支持在资源管理器中定位文件";
        return;
      }
      const res = await desktop.showItemInFolder(abs);
      if (res && res.ok === false) failed.value = `打开失败：${res.error ?? "路径不存在"}`;
      return;
    }
    const res = await desktop.openInApp?.(target, targetPath);
    if (!res || res.ok === false) failed.value = `打开失败：${res?.error ?? "未找到可用的应用"}`;
  } catch (e) {
    failed.value = `打开失败：${String(e)}`;
  }
}

async function copyPath(text: string, key: string) {
  const ok = await writeClipboardText(text);
  if (ok) {
    copiedKey.value = key;
    window.clearTimeout(copyTimer);
    copyTimer = window.setTimeout(() => { copiedKey.value = null; }, 2000);
  } else {
    failed.value = "无法写入剪贴板，请检查复制权限";
  }
}

function openFile(path: string, mode: "diff" | "content", _event?: MouseEvent) {
  if (!owner.value || p.model.sessionId !== p.turn.session_id) return;
  if (mode === "diff") {
    // plan-fix19-24：点击变更卡「审查」直接打开右侧面板的老版风格单/双栏/整文件标记变更查看器。
    const index = files.value.findIndex((f) => f.path === path);
    if (index >= 0) {
      void p.model.onAction("review-turn-file", {
        sessionId: p.turn.session_id,
        turnId: p.turn.id,
        files: files.value,
        index,
      });
      return;
    }
  }
  void p.model.onAction("open", { sessionId: p.turn.session_id, href: encodeURI(path), mode });
}

async function confirmRevert() {
  reverting.value = true;
  revertError.value = "";
  try {
    const res = await api.revertTurnFiles(p.turn.id, false);
    if (res && (res as { ok?: boolean }).ok !== false) {
      confirmOpen.value = false;
      retry.value++;
    } else {
      revertError.value = String((res as { message?: string; error?: string })?.message ?? (res as { error?: string })?.error ?? "撤销失败，文件可能在本轮后被修改");
    }
  } catch (e) {
    revertError.value = String(e);
  } finally {
    reverting.value = false;
  }
}

const list = computed<FileView>(() => ({
  files: files.value,
  limit: 5,
  showAll: showAll.value,
  more: () => { showAll.value = !showAll.value; },
  row({ path }): FileActions {
    const rel = path.replaceAll("\\", "/");
    const abs = toAbsPath(root.value, path);
    const parts = rel.split("/");
    const name = parts.pop()!;
    const absKey = `${rel}|abs`;
    const relKey = `${rel}|rel`;
    return {
      path,
      name,
      dir: parts.join("/"),
      icon: fileGlyph(name, false, false, 16),
      chevron: { d: "M6 9l6 6 6-6", size: 12, stroke: 2, name: "chevron-down" },
      open: (mode) => openFile(path, mode),
      show: () => void openWith("explorer", abs),
      menu: () => [
        ...(["explorer", "idea", "terminal", "vscode"] as OpenTarget[]).map((t) => ({
          key: t,
          label: TARGET_LABEL[t],
          divider: t === "vscode",
          symbol: { d: TARGET_GLYPH[t], size: 14, stroke: 1.8, name: t },
          icon: renderBrandIcon(t, 15),
          select: () => void openWith(t, abs),
        })),
        {
          key: "copy-abs",
          label: copiedKey.value === absKey ? "已复制" : "复制绝对路径",
          symbol: { d: copiedKey.value === absKey ? GLYPHS.check : GLYPHS.copy, size: 13, stroke: 1.9, name: "copy-abs" },
          select: () => void copyPath(abs, absKey),
        },
        {
          key: "copy-rel",
          label: copiedKey.value === relKey ? "已复制" : "复制相对路径",
          symbol: { d: copiedKey.value === relKey ? GLYPHS.check : GLYPHS.copy, size: 13, stroke: 1.9, name: "copy-rel" },
          select: () => void copyPath(rel, relKey),
        },
      ],
    };
  },
}));
</script>

<template>
  <section
    v-if="value && (files.length || p.unrecorded || value.unrecorded || (!value.complete && (evidence || value.records > 0)))"
    class="tcc-card"
    :class="{ 'is-collapsed': !open }"
  >
    <div class="tcc-head" @click="open = !open">
      <button
        type="button"
        class="tcc-chev"
        :class="{ 'is-open': open }"
        :aria-label="open ? '收起本轮文件变更' : '展开本轮文件变更'"
        :aria-expanded="open"
        @click.stop="open = !open"
      >
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="m6 9 6 6 6-6" />
        </svg>
      </button>
      <span class="tcc-count">{{ files.length ? files.length + " 个文件已更改" : "本轮文件变更未完整核实" }}</span>
      <span v-if="total" class="tcc-stat">
        <span class="tcc-add">+{{ total.add }}</span>
        <span class="tcc-del">-{{ total.del }}</span>
      </span>
      <span class="tcc-spacer" />
      <NTooltip v-if="files.length" :disabled="!revertHint">
        <template #trigger>
          <span class="tcc-revert" @click.stop>
            <NButton size="tiny" quaternary :disabled="!canRevert || reverting" @click="confirmOpen = true">
              <template #icon><Glyph :path="GLYPHS.undo" :size="13" /></template>
              撤销
            </NButton>
          </span>
        </template>
        {{ revertHint }}
      </NTooltip>
    </div>

    <NCollapseTransition :show="open">
      <div :inert="!open">
        <p v-if="unrecorded || value.unrecorded" class="tcc-note" role="status">部分文件的变更未能保存追踪记录，请先核对文件。</p>
        <p v-else-if="!value.complete" class="tcc-note" role="status">部分历史记录无法核对，清单可能不完整。</p>
        <p v-if="failed" class="tcc-note is-err" role="alert">{{ failed }}</p>
        <ChangedFiles v-if="files.length" :view="list" />
      </div>
    </NCollapseTransition>

    <NModal v-model:show="confirmOpen" preset="dialog" title="撤销文件改动" :closable="!reverting" :mask-closable="!reverting">
      <p v-if="revertError" class="tcc-note is-err">{{ revertError }}</p>
      <p v-else>将撤销本轮 {{ files.length }} 个文件的改动，保留对话。此操作不可恢复。</p>
      <template #action>
        <NButton size="small" :disabled="reverting" @click="confirmOpen = false">取消</NButton>
        <NButton size="small" type="error" :loading="reverting" @click="confirmRevert">确认撤销</NButton>
      </template>
    </NModal>
  </section>
</template>

<style scoped>
.tcc-note { font-size: var(--fs-sm); line-height: 1.55; padding: 4px 12px; color: var(--text-3); margin: 0; }
.tcc-note.is-err { color: var(--error); }
</style>
