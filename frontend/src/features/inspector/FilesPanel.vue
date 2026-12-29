<script setup lang="ts">
import DadaEmpty from "../../design/DadaEmpty.vue";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from "vue";
import { NButton, NDropdown, NModal, NSpin } from "naive-ui";
import { api, ApiError, previewApi, type TreeNode } from "../../../../client/src/api/client";
import {
  pathKey,
  relativeTo,
  toNodePath,
  replaceChildren,
  flatten,
  ancestorNodePaths,
  fillExpandedDirectories,
  loadTreeCollapsed,
  TREE_COLLAPSED_KEY,
  ROW_H,
  RESULT_H,
  NARROW_PX,
  WIDE_PX,
  type FlatRow,
} from "../../../../client/src/components/panel/FileTreePanel.core";
import type { FileRow, Scope } from "../../panels/Files";
import type { NativeScope } from "../../native/scope";
import type { TabKey } from "../../panels/Hub";
import type { Destination, Launch } from "../../native-inspector/link";
import FilesToolbar from "./FilesToolbar.vue";
import FilesTreeRows from "./FilesTreeRows.vue";
import FilesPreviewHead from "./FilesPreviewHead.vue";
import FilesCreateModal from "./FilesCreateModal.vue";
import FilesResource from "./FilesResource.vue";
import {
  basename,
  buildRemoteRows,
  collectExpandDirs,
  parentsOf,
  useFilesPanelOps,
  type ScopeSource,
} from "./useFilesPanelOps";
import "../../native-inspector/files.css";

const props = defineProps<{
  scope: NativeScope;
  kind: TabKey;
  owner: { sessionId: number | null; projectId: number | null };
  visible?: boolean;
  historyPaused?: boolean;
  cwd?: string;
  request?: Destination;
  launch: Launch;
}>();

const sid = props.owner.sessionId;
const pid = props.owner.projectId;
const prefix = useId();
const box = ref<HTMLElement>();
const list = ref<HTMLElement>();
const width = ref(300);
const height = ref(400);
const scrollTop = ref(0);
const cursor = ref(0);
const loaded = ref(false);

const narrow = computed(() => width.value < NARROW_PX);
const wide = computed(() => width.value >= WIDE_PX);
const collapsed = ref(loadTreeCollapsed());
const hidden = ref(false);
const busy = ref(false);
const searching = ref(false);

const nodes = shallowRef<TreeNode[]>([]);
const opened = ref(new Set<string>());
const matches = shallowRef<string[]>([]);
const query = ref("");
const ext = ref("");
const mode = ref<Scope>("tree");
const selected = ref("");
const rev = ref(0);
const rootPath = ref(props.cwd || "");
const notice = ref("");

const remote = computed(() => mode.value !== "tree" && !!query.value.trim());
const itemSize = computed(() => (remote.value ? RESULT_H : ROW_H));

const rows = computed<FlatRow[]>(() =>
  remote.value ? buildRemoteRows(rootPath.value, matches.value, query.value) : flatten(nodes.value, opened.value, query.value),
);

const current = computed(() => rows.value[cursor.value]?.node);
const showTree = computed(() => !selected.value || (!narrow.value && !collapsed.value));

function makeSource(value: string): ScopeSource | undefined {
  return pid != null && sid != null ? { source: "project", session_id: sid, project_id: pid, path: value } : undefined;
}

function workspaceRoot() {
  const session = props.scope.sessions.find((v) => v.id === sid);
  return rootPath.value || props.cwd || session?.worktree_path || props.scope.projects.find((v) => v.id === pid)?.path || "";
}

function rel(value: string) {
  const root = workspaceRoot();
  return pathKey(value) === pathKey(root) ? "" : relativeTo(root, value);
}

function absolute(value: string) {
  return toNodePath(workspaceRoot(), rel(value));
}

let disposed = false;
let epoch = 0;
let readController: AbortController | undefined;
const waiting = new Set<string>();
let resizeObserver: ResizeObserver | undefined;

const {
  edit,
  editName,
  editError,
  saving,
  menu,
  contextOptions,
  previewFileRel,
  previewOptions,
  deleteContent,
  startEdit,
  cancelEdit,
  applyEdit,
  openFolder,
  openContext,
  onContextSelect,
  onTreeKeydown,
  onPanelKeydown,
  openPath,
  onEditNameChange,
} = useFilesPanelOps({
  props,
  sid,
  pid,
  prefix,
  list,
  height,
  itemSize,
  rows,
  opened,
  selected,
  rootPath,
  notice,
  cursor,
  rev,
  narrow,
  rel,
  absolute,
  isDisposed: () => disposed,
  load,
  move,
  expand,
  reveal,
  select,
  activateRow,
  closePreview,
});

onMounted(() => {
  resizeObserver = new ResizeObserver((changes) => {
    for (const entry of changes) {
      if (!entry.contentRect.width) continue;
      if (entry.target === box.value) width.value = entry.contentRect.width;
      else height.value = entry.contentRect.height;
    }
  });
  if (box.value) resizeObserver.observe(box.value);
  if (list.value) resizeObserver.observe(list.value);
});

onBeforeUnmount(() => {
  disposed = true;
  resizeObserver?.disconnect();
  readController?.abort();
  epoch++;
});

async function load() {
  if (!pid || disposed || props.historyPaused) return;
  readController?.abort();
  const ac = (readController = new AbortController());
  const id = ++epoch;
  const show = hidden.value;
  const applies = () => !ac.signal.aborted && epoch === id;
  busy.value = true;
  notice.value = "";
  waiting.clear();
  try {
    const src = makeSource("");
    const info = src ? await previewApi.children(src, ac.signal, 8, show) : await api.getProjectTree(pid, 8, show);
    if (!applies()) return;
    // 旧后端有时只返回根目录元数据，首次展开再补一次浅层子项，避免右栏只显示一个根节点。
    let rootChildren = Array.isArray(info.children) ? info.children : [];
    if (!Array.isArray(info.children)) {
      const retry = src
        ? await previewApi.children(src, ac.signal, 1, show)
        : await api.getProjectTree(pid, 1, show);
      if (!applies()) return;
      if (Array.isArray(retry.children)) rootChildren = retry.children;
    }
    const root: TreeNode = {
      name: props.scope.projects.find((v) => v.id === pid)?.name || basename(info.path),
      type: "dir",
      path: info.path,
      children: rootChildren,
    };
    if (!loaded.value) opened.value.add(pathKey(root.path));
    const missed = new Set<string>();
    if (src) {
      await fillExpandedDirectories(
        root,
        opened.value,
        async (dir) => (await previewApi.children({ ...src, path: dir }, ac.signal, 1, show)).children,
        applies,
        missed,
      );
    }
    if (!applies()) return;
    rootPath.value = info.path;
    nodes.value = [root];
    loaded.value = true;
    if (missed.size) notice.value = "部分目录未能展开，重新打开即可重试。";
    if (!selected.value) move(cursor.value, false);
  } catch (e) {
    if (applies()) {
      notice.value = e instanceof ApiError && (e.status === 403 || e.status === 404)
        ? "当前窗口尚未授予该项目的目录读取权限。"
        : "无法读取项目目录，请刷新重试。";
    }
  } finally {
    if (applies()) busy.value = false;
  }
}

let dirty = false;
let timer = 0;
function queueRefresh() {
  clearTimeout(timer);
  timer = window.setTimeout(() => {
    if (!disposed && dirty && props.visible && !props.historyPaused) {
      dirty = false;
      void load();
    }
  }, 250);
}

const releaseSession = props.scope.onSession?.((event, payload) => {
  if (payload.session_id != null && payload.session_id !== sid) return;
  if (!/^(?:file|project_file|workspace|artifact|changes)\./.test(event)) return;
  dirty = true;
  if (props.visible && !props.historyPaused) queueRefresh();
});

onBeforeUnmount(() => {
  releaseSession?.();
  clearTimeout(timer);
});

// plan-ui07-1 附件只用消息归属预览，文件名不参与项目树定位、修改或删除。
const attachment = shallowRef<{source:NonNullable<Destination["attachment"]>;name:string}>();
const attachmentKey = computed(() => {
  const src = attachment.value?.source;
  if (!src) return "";
  if (src.source === "attachment") return `att:${src.session_id}:${src.message_id}:${src.file_id}`;
  if (src.source === "local_ref") return `ref:${src.session_id ?? 0}:${src.path}`;
  return `up:${src.file_id}:${src.filename}`;
});
let intent = 0;
// 历史视图盖住普通文件工具时暂停目录任务，但保留树节点、查询、高度和滚动。
watch(() => props.historyPaused, paused => {
  if (!paused) return;
  clearTimeout(timer);
  readController?.abort();
  epoch++;
  busy.value = false;
  waiting.clear();
  menu.value = undefined;
  if (!saving.value) edit.value = undefined;
}, {flush:"sync"});
watch(
  () => [props.visible, props.request?.sequence],
  () => {
    if (props.historyPaused) return;
    if (!props.visible) {
      menu.value = undefined;
      if (!saving.value) edit.value = undefined;
      return;
    }
    if ((!loaded.value && !busy.value) || dirty) {
      dirty = false;
      void load();
    }
    const r = props.request;
    if (r?.path && r.sequence > intent) {
      intent = r.sequence;
      attachment.value = r.attachment ? {source:r.attachment,name:r.path} : undefined;
      if (!r.attachment) select(r.path);
    }
  },
  { immediate: true },
);

function move(index: number, focus = true) {
  const n = (cursor.value = Math.max(0, Math.min(index, rows.value.length - 1)));
  const pos = n * itemSize.value;
  if (pos < scrollTop.value) scrollTop.value = pos;
  else if (pos + itemSize.value > scrollTop.value + height.value) {
    scrollTop.value = pos + itemSize.value - height.value;
  }
  void nextTick(() => {
    if (!list.value) return;
    list.value.scrollTop = scrollTop.value;
    if (focus) list.value.focus({ preventScroll: true });
  });
}

watch([query, mode, ext, hidden, () => props.visible, () => props.historyPaused], (_, prior, stop) => {
  if (props.historyPaused) { searching.value = false; return; }
  if (!props.visible || prior?.[5]) return;
  matches.value = [];
  searching.value = false;
  scrollTop.value = 0;
  cursor.value = 0;
  if (list.value) list.value.scrollTop = 0;
  if (!remote.value || !pid) return;
  const ac = new AbortController();
  searching.value = true;
  const t = window.setTimeout(async () => {
    try {
      const found = await api.projectFileSearch(pid, query.value.trim(), 100, hidden.value, {
        sessionId: sid,
        mode: mode.value === "content" ? "content" : "path",
        extension: ext.value,
        signal: ac.signal,
      });
      if (!ac.signal.aborted) matches.value = found;
    } catch (e) {
      if (!ac.signal.aborted) notice.value = e instanceof ApiError && e.message.trim() ? `搜索失败：${e.message.trim()}` : "搜索失败，请检查项目。";
    } finally {
      if (!ac.signal.aborted) searching.value = false;
    }
  }, 170);
  stop(() => {
    clearTimeout(t);
    ac.abort();
  });
});

async function expand(node: TreeNode) {
  if (props.historyPaused) return;
  const key = pathKey(node.path);
  opened.value.add(key);
  if (node.children != null || waiting.has(key)) return;
  const id = epoch;
  const src = makeSource(node.path);
  if (!src) {
    notice.value = "请在会话内打开更深层目录。";
    return;
  }
  waiting.add(key);
  try {
    const data = await previewApi.children(src, readController?.signal, 1, hidden.value);
    if (id === epoch) nodes.value = replaceChildren(nodes.value, node.path, data.children);
  } catch (e) {
    if (id === epoch) {
      opened.value.delete(key);
      notice.value = e instanceof ApiError && e.message.trim()
        ? e.message.trim()
        : e instanceof ApiError && (e.status === 403 || e.status === 404)
          ? "没有读取该子目录的权限。"
          : "无法读取子目录。";
    }
  } finally {
    if (id === epoch) waiting.delete(key);
  }
}

function expandFirst() {
  opened.value = collectExpandDirs(nodes.value);
  move(0);
}

function collapseAll() {
  opened.value.clear();
  move(0);
}

async function reveal(relative: string) {
  if (!relative) return;
  mode.value = "tree";
  query.value = "";
  collapsed.value = false;
  const root = rootPath.value;
  const id = epoch;
  await nextTick();
  for (const ancestor of [root, ...ancestorNodePaths(root, relative)]) {
    if (disposed || id !== epoch) return;
    const row = rows.value.find((r) => pathKey(r.node.path) === pathKey(ancestor));
    if (row) await expand(row.node);
  }
  if (disposed || id !== epoch) return;
  const n = rows.value.findIndex((r) => pathKey(rel(r.node.path)) === pathKey(relative));
  move(n);
  if (n < 0) notice.value = "文件未列出，可显示隐藏项或按路径搜索。";
}

function select(value: string) {
  selected.value = value;
  void nextTick(() =>
    box.value?.querySelector<HTMLButtonElement>(".ft-preview-head button")?.focus({ preventScroll: true }),
  );
}

function activateRow(row: FlatRow, i: number) {
  move(i);
  if (row.node.type === "dir") {
    if (row.open) opened.value.delete(pathKey(row.node.path));
    else void expand(row.node);
  } else {
    select(row.node.path);
  }
}

function closePreview() {
  selected.value = "";
  move(cursor.value);
}

function toggleCollapsed() {
  collapsed.value = !collapsed.value;
  try {
    localStorage.setItem(TREE_COLLAPSED_KEY, collapsed.value ? "1" : "0");
  } catch {
    /* 仅本次生效 */
  }
}

function onTreeScroll(e: Event) {
  scrollTop.value = (e.currentTarget as HTMLElement).scrollTop;
}

const windowRange = computed(() => {
  const lh = itemSize.value;
  const count = rows.value.length;
  const start = Math.max(0, Math.floor(scrollTop.value / lh) - 5);
  const last = Math.min(count, Math.ceil((scrollTop.value + height.value) / lh) + 5);
  return { start, last, count, lh };
});

const activeDescendant = computed(() => {
  const { start, last } = windowRange.value;
  return cursor.value >= start && cursor.value < last ? `${prefix}-${cursor.value}` : undefined;
});

const viewportRows = computed<FileRow[]>(() => {
  const { start, last, lh } = windowRange.value;
  const result: FileRow[] = [];
  for (let n = start; n < last; n++) {
    const row = rows.value[n];
    const v = row.node;
    const dir = v.type === "dir";
    result.push({
      path: v.path,
      id: `${prefix}-${n}`,
      dir,
      open: row.open,
      selected: !!selected.value && pathKey(absolute(selected.value)) === pathKey(v.path),
      depth: row.depth,
      name: v.name,
      folder: row.directory,
      hit: row.hit,
      cursor: n === cursor.value,
      offset: n * lh,
      editing: false,
      activate: () => activateRow(row, n),
      context: (x, y) => {
        cursor.value = n;
        openContext(v, x, y);
      },
    });
  }
  return result;
});

const previewSource = computed(() => (selected.value ? makeSource(previewFileRel.value) : undefined));

function toggleHidden() {
  hidden.value = !hidden.value;
  void load();
}

function locateDirectory(dir: string) {
  selected.value = "";
  void reveal(rel(dir));
}

function noop() {}
</script>

<template>
  <p v-if="!pid" class="ni-notice" role="status">请先选择一个项目。</p>

  <div
    v-else
    ref="box"
    :class="['ft-panel', 'ni-files', narrow && 'is-narrow']"
    :inert="historyPaused"
    @keydown="attachment || historyPaused ? undefined : onPanelKeydown($event)"
  >
    <section v-if="attachment" class="ft-preview" @keydown.esc.stop="attachment=undefined">
      <div class="ft-preview-head ft-attachment-head">
        <NButton quaternary size="small" @click="attachment=undefined">返回文件</NButton>
        <span class="attachment-name">{{ attachment.name }}</span>
      </div>
      <FilesResource :key="attachmentKey"
        :source="attachment.source" :path="attachment.name" :project="pid" :locate="noop"/>
    </section>
    <div v-if="!attachment && notice" role="alert" class="ni-notice">
      {{ notice }}
      <NButton quaternary size="small" @click="load">重新读取</NButton>
    </div>

    <div v-show="!attachment"
      :class="[
        'ft-body',
        selected && 'has-preview',
        wide && 'is-wide',
        selected && collapsed && !narrow && 'tree-collapsed',
      ]"
    >
      <div class="ft-tree-col" :inert="!showTree" :aria-hidden="!showTree">
        <FilesToolbar
          :root="rootPath"
          :remote="remote"
          :active="!!selected"
          :hidden="hidden"
          :filter="query"
          :extension="ext"
          :scope="mode"
          :new-file="() => startEdit('file', current)"
          :new-folder="() => startEdit('dir', current)"
          :locate="() => openPath(rel(selected))"
          :hidden-items="toggleHidden"
          :expand="expandFirst"
          :collapse="collapseAll"
          :refresh="() => void load()"
          :open-root="() => void openFolder()"
          :change-scope="(v) => (mode = v)"
          :change-extension="(v) => (ext = v)"
          :change-filter="(v) => (query = v)"
        />

        <NSpin v-if="busy || searching" size="small" class="ni-file-busy" />

        <div
          ref="list"
          class="ft-tree"
          role="tree"
          tabindex="0"
          aria-label="项目文件"
          :aria-activedescendant="activeDescendant"
          :aria-busy="busy || searching"
          @keydown="onTreeKeydown"
          @scroll="onTreeScroll"
        >
          <FilesTreeRows
            :viewport="viewportRows"
            :menu-open="!!menu"
            :row-height="windowRange.lh"
            :height="windowRange.count * windowRange.lh"
            :remote="remote"
            value=""
            error=""
            :busy="false"
            :type="noop"
            :save="noop"
            :cancel="noop"
          />
          <DadaEmpty v-if="!windowRange.count" size="sm" :heading="busy || searching ? '读取中…' : query ? '没有匹配的文件' : '目录为空'"/>
        </div>
      </div>

      <div v-if="selected" class="ft-preview">
        <FilesPreviewHead
          :narrow="narrow"
          :collapsed="collapsed"
          :deleted="false"
          :file="basename(selected)"
          :path="absolute(selected)"
          :options="previewOptions"
          :switch-mode="noop"
          :close="closePreview"
          :toggle="toggleCollapsed"
          :parents="parentsOf(previewFileRel)"
          :locate="openPath"
        />
        <FilesResource
          :key="`${previewFileRel}:${rev}`"
          :source="previewSource"
          :project="pid"
          :path="previewFileRel"
          :locate="locateDirectory"
        />
      </div>
      <DadaEmpty v-else-if="wide" class="ft-wide-empty" heading="选择左侧文件进行预览" />
    </div>

    <NDropdown
      v-if="menu && !historyPaused"
      trigger="manual"
      :show="true"
      :x="menu.x"
      :y="menu.y"
      placement="bottom-start"
      :options="contextOptions"
      @clickoutside="menu = undefined"
      @select="onContextSelect"
    />

    <NModal
      v-if="!historyPaused && edit && edit.action === 'delete'"
      :show="true"
      preset="dialog"
      title="确认移到回收站？"
      :content="deleteContent"
      :mask-closable="false"
      :closable="!saving"
      :close-on-esc="!saving"
      type="error"
      positive-text="移到回收站"
      negative-text="取消"
      :loading="saving"
      @positive-click="applyEdit"
      @negative-click="cancelEdit"
      @update:show="(v) => !v && cancelEdit()"
    />

    <FilesCreateModal
      v-else-if="!historyPaused && edit"
      :title="edit.title"
      :parent="edit.parent || rootPath"
      :value="editName"
      :busy="saving"
      :error="editError"
      :cancel="cancelEdit"
      :save="() => void applyEdit()"
      :change="onEditNameChange"
    />
  </div>
</template>

<style scoped>
.attachment-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; line-height:1.5; font-size:13px; font-weight:500; }
.ni-files .ft-preview > .ft-attachment-head { display:flex; align-items:center; gap:8px; padding:7px 10px; background:var(--bg-panel); border-bottom:1px solid var(--border-light,var(--border)); }
.ni-files .ft-preview > .ft-preview-head:not(.ft-attachment-head) { display:flex; flex-direction:column; align-items:stretch; padding:0; background:var(--bg-panel); border-bottom:1px solid var(--border-light,var(--border)); }
</style>
