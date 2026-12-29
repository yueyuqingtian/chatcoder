<script setup lang="ts">
/** 新建 / 编辑项目弹窗（1:1 复刻 ProjectDialog.tsx，复用 workspace-dialogs/{Project,Folders}.ts）。 */
import { computed, h, nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { NButton, NModal } from "naive-ui";
import { api, ApiError } from "../../../../client/src/api/client";
import { GLYPHS, type GlyphKey } from "../../../../client/src/components/iconkit/glyphs";
import { PROJECT_ICON_DEFS } from "../../../../client/src/components/project/projectIconData";
import {
  DEFAULT_PROJECT_ICON, PROJECT_COLORS, projectColorKey, projectColorVar, projectIconKey, suggestProjectColor,
} from "../../../../client/src/components/project/projectMeta";
import { readChildNames } from "../../../../client/src/utils/dirDrop";
import type { NativeScope } from "../../native/scope";
import { getShellPort } from "../../ports/hostPort";
import { actions as renderActions, fields as renderFields, section as renderSection, source as renderSource } from "../../workspace-dialogs/Project";
import { FolderList, type BrowserProps } from "../../workspace-dialogs/Folders";
import { closeProjectDialog, projectDialogState } from "./projectDialogStore";
import "../../workspace-dialogs/workspace.css";

const { scope } = defineProps<{ scope: NativeScope }>();

const DEF_BY_KEY = new Map(PROJECT_ICON_DEFS.map(d => [d.key, d]));
const ICON_PAIRS = PROJECT_ICON_DEFS.map(d => ({ key: d.key, label: d.label }));
const COLOR_PAIRS = PROJECT_COLORS.map(c => ({ key: c.key, label: c.label }));

function baseName(raw: string): string {
  return raw.replace(/\\/g, "/").replace(/\/+$/, "").split("/").filter(Boolean).pop() || raw;
}
function samePath(a: string, b: string): boolean {
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  return norm(a) === norm(b);
}
function renderIconSvg(key: string, size: number) {
  const def = DEF_BY_KEY.get(projectIconKey(key)) ?? PROJECT_ICON_DEFS[0];
  return h("svg", {
    width: size, height: size, viewBox: "0 0 24 24", fill: "none",
    stroke: "currentColor", "stroke-width": size <= 16 ? 1.85 : 1.7,
    "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": true,
  }, [h("path", { d: GLYPHS[def.glyph as GlyphKey] ?? GLYPHS.folder })]);
}
function renderFolderSvg(name: string) {
  return renderIconSvg(name.toLowerCase().includes("code") ? "code" : "folder", 15);
}

const name = ref("");
const path = ref("");
const icon = ref(DEFAULT_PROJECT_ICON);
const color = ref("blue");
const indexOn = ref(true);
const indexInitial = ref<boolean | null>(null);
const busy = ref(false);
const picking = ref(false);
const browsing = ref(false);
const over = ref(false);
const invalidDrop = ref(false);
const resolving = ref(false);
const candidates = shallowRef<Array<{ name: string; path: string }>>([]);
const error = ref("");
const notice = ref("");
const archivedPrompt = shallowRef<{ project_id: number; name: string; path: string } | null>(null);

const listing = shallowRef<BrowserProps["listing"]>(null);
const browseLoading = ref(false);
const browseError = ref<string | null>(null);
let autoName = true;
let dragDepth = 0;
let nameInputEl: HTMLInputElement | null = null;
let visitToken = 0;
let chooseToken = 0;

const editing = computed(() =>
  projectDialogState.mode === "edit" ? scope.projects.find(p => p.id === projectDialogState.projectId) ?? null : null,
);
const isEdit = computed(() => projectDialogState.mode === "edit" && !!editing.value);
const iconLabel = computed(() => DEF_BY_KEY.get(icon.value)?.label ?? "文件夹");
const colorLabel = computed(() => PROJECT_COLORS.find(c => c.key === color.value)?.label ?? "石墨");
const shell = getShellPort();

async function browseDir(target: string) {
  browseLoading.value = true;
  browseError.value = null;
  try {
    const res = await api.browseDirs(target || undefined);
    listing.value = {
      path: res.path, parent: res.parent ?? null,
      crumbs: res.crumbs ?? [], entries: res.entries ?? [],
      places: res.places ?? [], truncated: res.truncated,
    };
  } catch (e) {
    browseError.value = e instanceof Error ? e.message : "无法读取该目录";
  } finally {
    browseLoading.value = false;
  }
}

watch(
  () => [projectDialogState.open, projectDialogState.mode, projectDialogState.projectId] as const,
  ([open, mode]) => {
    if (!open) return;
    const token = ++visitToken;
    chooseToken++;
    error.value = "";
    notice.value = "";
    candidates.value = [];
    archivedPrompt.value = null;
    busy.value = false;
    picking.value = false;
    browsing.value = false;
    over.value = false;
    invalidDrop.value = false;
    resolving.value = false;
    dragDepth = 0;

    if (mode === "edit" && editing.value) {
      const target = editing.value;
      name.value = target.name || baseName(target.path);
      path.value = target.path;
      icon.value = projectIconKey(target.icon);
      color.value = projectColorKey(target.color);
      autoName = false;
      indexInitial.value = null;
      void api.symbolIndexWorkspaces()
        .then(res => {
          if (token !== visitToken) return;
          const hit = res.workspaces.find(w => samePath(w.workspace, target.path));
          const on = Boolean(hit?.enabled);
          indexOn.value = on;
          indexInitial.value = on;
        })
        .catch(() => {
          if (token !== visitToken) return;
          indexOn.value = false;
          indexInitial.value = false;
        });
      void nextTick(() => nameInputEl?.focus());
    } else {
      name.value = "";
      path.value = "";
      icon.value = DEFAULT_PROJECT_ICON;
      color.value = suggestProjectColor(scope.projects.map(p => p.color));
      indexOn.value = true;
      indexInitial.value = null;
      autoName = true;
    }
  },
);

onBeforeUnmount(() => { visitToken++; chooseToken++; });

function applyPath(dir: string) {
  chooseToken++;
  picking.value = false;
  resolving.value = false;
  const clean = dir.trim();
  if (!clean) return;
  path.value = clean;
  error.value = "";
  notice.value = "";
  browsing.value = false;
  candidates.value = [];
  if (autoName || !name.value.trim()) {
    name.value = baseName(clean);
    autoName = true;
  }
  void nextTick(() => nameInputEl?.focus());
}

async function pickFolder() {
  if (isEdit.value || picking.value || resolving.value || busy.value) return;
  const ticket = ++chooseToken;
  notice.value = "";
  error.value = "";
  picking.value = true;
  try {
    if (shell.canSelectDirectory) {
      const dir = await shell.selectDirectory();
      if (ticket === chooseToken && typeof dir === "string" && dir.trim()) applyPath(dir);
      return;
    }
    const res = await api.pickDirectory();
    if (ticket !== chooseToken) return;
    if (res.path) applyPath(res.path);
    else if (res.unsupported) { browsing.value = true; void browseDir(""); }
  } catch (e) {
    if (ticket !== chooseToken) return;
    if (e instanceof ApiError && e.status === 409) error.value = e.message;
    else { browsing.value = true; void browseDir(""); }
  } finally {
    if (ticket === chooseToken) picking.value = false;
  }
}

function onDragEnter(e: DragEvent) {
  if (isEdit.value) return;
  e.preventDefault();
  dragDepth++;
  over.value = true;
}
function onDragOver(e: DragEvent) {
  if (isEdit.value) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
}
function onDragLeave(e: DragEvent) {
  if (isEdit.value) return;
  e.preventDefault();
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) over.value = false;
}
async function onDrop(e: DragEvent) {
  if (isEdit.value) return;
  e.preventDefault();
  dragDepth = 0;
  over.value = false;
  error.value = "";
  notice.value = "";
  candidates.value = [];

  const dt = e.dataTransfer;
  const item = dt?.items ? Array.from(dt.items).find(it => it.kind === "file") : null;
  const entry = item?.webkitGetAsEntry?.() ?? null;
  const file = item?.getAsFile() ?? dt?.files?.[0] ?? null;

  if (entry && !entry.isDirectory) {
    invalidDrop.value = true;
    error.value = "请拖入文件夹，而不是单个文件。";
    setTimeout(() => (invalidDrop.value = false), 600);
    return;
  }

  // plan-ui08-1 经分域窄权限 ShellPort 获取拖拽文件夹真实路径，不直接引用全局桥。
  const absPath = file ? shell.getPathForFile(file) : "";
  if (absPath) {
    applyPath(absPath);
    return;
  }
  if (!entry || !entry.isDirectory) {
    error.value = "未能读取文件夹路径，请点击「选择文件夹」或使用内置目录浏览。";
    return;
  }
  resolving.value = true;
  const ticket = ++chooseToken;
  try {
    const kids = await readChildNames(entry as FileSystemDirectoryEntry);
    const res = await api.resolveDir(entry.name, kids);
    if (ticket !== chooseToken) return;
    const list = res.candidates ?? [];
    if (list.length === 1) applyPath(list[0].path);
    else if (list.length > 1) {
      candidates.value = list;
      notice.value = `找到 ${list.length} 个同名文件夹，请选择一个：`;
    } else {
      error.value = `没能在本机定位「${entry.name}」，请点击上方区域选择文件夹。`;
    }
  } catch {
    if (ticket === chooseToken) error.value = "定位拖入文件夹失败，请点击上方区域选择。";
  } finally {
    if (ticket === chooseToken) resolving.value = false;
  }
}

function pickProject(id: number) {
  if (projectDialogState.onPicked) projectDialogState.onPicked(id);
  else scope.selectProject(id);
}

async function restoreArchivedProject() {
  const prompt = archivedPrompt.value;
  if (!prompt || busy.value) return;
  busy.value = true;
  error.value = "";
  try {
    await api.updateProject(prompt.project_id, { archived: false, name: name.value.trim() || undefined, icon: icon.value, color: color.value });
    await scope.reload();
    pickProject(prompt.project_id);
    archivedPrompt.value = null;
    closeProjectDialog();
    scope.notify(`已恢复并打开项目「${prompt.name}」`);
  } catch {
    error.value = "恢复归档项目失败，请前往设置 › 归档手动恢复。";
  } finally {
    busy.value = false;
  }
}

async function submit() {
  if (busy.value || picking.value || resolving.value) return;
  error.value = "";
  const trimmedPath = path.value.trim();
  const trimmedName = name.value.trim();
  if (!isEdit.value && !trimmedPath) {
    error.value = "请先选择项目文件夹。";
    return;
  }

  // 新建时若路径已存在于未归档项目，直接切换过去
  if (!isEdit.value) {
    const existing = scope.projects.find(p => !p.archived && samePath(p.path, trimmedPath));
    if (existing) {
      pickProject(existing.id);
      closeProjectDialog();
      scope.notify(`已打开已有项目「${existing.name || baseName(existing.path)}」`);
      return;
    }
  }

  busy.value = true;
  try {
    if (isEdit.value && editing.value) {
      const target = editing.value;
      await api.updateProject(target.id, {
        name: trimmedName || baseName(target.path),
        icon: icon.value,
        color: color.value,
      });
      if (indexInitial.value !== null && indexOn.value !== indexInitial.value) {
        try {
          if (indexOn.value) await api.symbolIndexEnable(target.path);
          else await api.symbolIndexDisable(target.path);
        } catch {
          scope.notify("项目信息已保存，但索引开关更新未成功。");
        }
      }
      await scope.reload();
      closeProjectDialog();
      scope.notify("项目已更新");
      return;
    }

    const created = await api.createProject({
      path: trimmedPath,
      name: trimmedName || baseName(trimmedPath),
      icon: icon.value,
      color: color.value,
    });
    if (indexOn.value) {
      void api.symbolIndexEnable(created.path || trimmedPath).catch(() => {});
    }
    await scope.reload();
    pickProject(created.id);
    closeProjectDialog();
    scope.notify(`已添加项目「${created.name || baseName(created.path)}」`);
  } catch (e) {
    if (e instanceof ApiError && e.status === 409) {
      const detail = (e.detail && typeof e.detail === "object") ? e.detail as Record<string, unknown> : {};
      if (detail.code === "project_archived" && typeof detail.project_id === "number") {
        archivedPrompt.value = {
          project_id: detail.project_id,
          name: String(detail.name || baseName(trimmedPath)),
          path: String(detail.path || trimmedPath),
        };
        return;
      }
    }
    error.value = e instanceof Error ? e.message : "操作失败，请检查路径权限后重试。";
  } finally {
    busy.value = false;
  }
}

const SourceSlot = () =>
  renderSection(
    "源文件夹",
    renderSource(
      {
        path: path.value,
        label: path.value ? baseName(path.value) : "",
        edit: isEdit.value,
        over: over.value,
        invalid: invalidDrop.value,
        picking: picking.value,
        resolving: resolving.value,
        disabled: busy.value || picking.value || resolving.value,
        browse: pickFolder,
        clear: () => { path.value = ""; error.value = ""; notice.value = ""; candidates.value = []; },
      },
      renderIconSvg(icon.value, 18),
    ),
    !isEdit.value && !browsing.value ? "支持拖入或点击" : undefined,
  );

const FieldsSlot = () =>
  h("div", { class: "wb-project-fields" }, renderFields(
    {
      name: name.value, icon: icon.value, color: color.value,
      iconLabel: iconLabel.value, colorLabel: colorLabel.value,
      index: indexOn.value, locked: false, busy: busy.value,
      changeName: v => { name.value = v; autoName = !v.trim(); },
      input: el => { nameInputEl = el; },
      submit: () => void submit(),
      pickIcon: v => { icon.value = v; },
      pickColor: v => { color.value = v; },
      toggle: v => { indexOn.value = v; },
    },
    { icons: ICON_PAIRS, colors: COLOR_PAIRS, symbol: renderIconSvg, swatch: projectColorVar },
  ));

const FooterSlot = () =>
  h("div", { style: "display:flex;justify-content:flex-end;gap:8px" }, renderActions({
    busy: busy.value,
    disabled: (!isEdit.value && !path.value.trim()) || picking.value || resolving.value,
    label: isEdit.value ? "保存更改" : "创建项目",
    cancel: () => { if (!busy.value) closeProjectDialog(); },
    submit: () => void submit(),
  }));

const BrowserSlot = () =>
  h("div", { class: "wb-source-folders" }, [
    h(FolderList, {
      view: {
        listing: listing.value,
        loading: browseLoading.value,
        error: browseError.value,
        enter: target => void browseDir(target),
        choose: applyPath,
        cancel: () => { browsing.value = false; },
        icon: renderFolderSvg,
      },
    }),
  ]);
</script>

<template>
  <NModal
    :show="projectDialogState.open"
    preset="card"
    :title="isEdit ? '编辑项目' : '新建项目'"
    style="width: min(560px, 94vw); border-radius: var(--r-pop)"
    :closable="!busy"
    :auto-focus="false"
    :mask-closable="!busy"
    :close-on-esc="!busy"
    @update:show="v => { if (!v && !busy) closeProjectDialog(); }"
  >
    <div
      class="wb-workspace-part pd-body"
      @dragenter="onDragEnter"
      @dragover="onDragOver"
      @dragleave="onDragLeave"
      @drop="onDrop"
    >
      <template v-if="browsing">
        <BrowserSlot />
      </template>
      <template v-else>
        <SourceSlot />
        <div v-if="candidates.length" class="pd-cands">
          <small v-if="notice">{{ notice }}</small>
          <button v-for="c in candidates" :key="c.path" type="button" class="pd-cand-row" @click="applyPath(c.path)">
            <strong>{{ c.name }}</strong>
            <span>{{ c.path }}</span>
          </button>
        </div>
        <FieldsSlot />
      </template>
      <p v-if="error" class="pd-err" role="alert">{{ error }}</p>
    </div>
    <template v-if="!browsing" #footer>
      <FooterSlot />
    </template>
  </NModal>

  <!-- 已归档项目恢复确认提示（HTTP 409 project_archived） -->
  <NModal
    :show="!!archivedPrompt"
    preset="card"
    title="项目已归档"
    style="width: min(440px, 92vw); border-radius: var(--r-pop)"
    :closable="!busy"
    :auto-focus="false"
    :mask-closable="!busy"
    :close-on-esc="!busy"
    @update:show="v => { if (!v && !busy) archivedPrompt = null; }"
  >
    <p class="pd-arch-msg">
      文件夹「<strong>{{ archivedPrompt?.name }}</strong>」（<code>{{ archivedPrompt?.path }}</code>）之前已被归档。是否立即恢复并打开？
    </p>
    <template #footer>
      <div style="display:flex;justify-content:flex-end;gap:8px">
        <NButton size="small" quaternary :disabled="busy" @click="archivedPrompt = null">取消</NButton>
        <NButton size="small" type="primary" :loading="busy" @click="restoreArchivedProject">恢复并打开</NButton>
      </div>
    </template>
  </NModal>
</template>

<style scoped>
.pd-body { display: grid; gap: 16px; padding-top: 2px; min-width: 0; }
.pd-body :deep(.wb-project-fields) { display: grid; gap: 16px; }
.pd-body :deep(.ui-dsec-head) { display: flex; align-items: baseline; justify-content: space-between; gap: 12px; margin-bottom: 8px; }
.pd-body :deep(.ui-dsec-title) { font-size: 13px; font-weight: 600; color: var(--text-1); }
.pd-body :deep(.ui-dsec-aside) { font-size: 12px; color: var(--text-3); }
.pd-body :deep(.pd-divider) { height: 1px; background: var(--border-light, var(--border)); margin-block: 2px; }
.pd-cands { display: grid; gap: 4px; padding: 8px; border-radius: var(--r-md); background: var(--bg-panel); border: 1px solid var(--border); }
.pd-cands small { color: var(--text-2); font-size: 12px; }
.pd-cand-row {
  display: grid; gap: 2px; text-align: left; padding: 6px 8px; border-radius: var(--r-md);
  border: 1px solid transparent; background: transparent; cursor: pointer;
}
.pd-cand-row:hover { background: var(--bg-hover); border-color: var(--border); }
.pd-cand-row strong { font-size: 12.5px; color: var(--text-1); }
.pd-cand-row span { font-size: 11.5px; color: var(--text-3); overflow-wrap: anywhere; }
.pd-err { margin: 0; color: var(--error); font-size: 12.5px; }
.pd-arch-msg { margin: 0; font-size: 13.5px; line-height: 1.6; color: var(--text-1); overflow-wrap: anywhere; }
.pd-arch-msg code { font-size: 12px; color: var(--text-2); }
</style>
