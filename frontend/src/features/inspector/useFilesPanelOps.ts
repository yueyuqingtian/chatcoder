import { computed, ref, shallowRef, type ComputedRef, type Ref } from "vue";
import { api, type PreviewSource, type TreeNode } from "../../../../client/src/api/client";
import { pathKey, toNodePath, type FlatRow } from "../../../../client/src/components/panel/FileTreePanel.core";
import type { Command } from "../../panels/Files";
import type { NativeScope } from "../../native/scope";
import { getShellPort } from "../../ports/hostPort";
import { writeClipboardText } from "../../core/clipboard";

export const slash = (s: string) => s.replaceAll("\\", "/").replace(/\/+$/, "");
export const basename = (s: string) => slash(s).split("/").at(-1) || s;
export const parentsOf = (s: string) => slash(s).split("/").slice(0, -1);
export const isValidRel = (v: string) =>
  !!v &&
  !/^([a-z]:|\/)/i.test(v) &&
  v.split("/").every((seg) => !!seg && seg !== "." && seg !== ".." && !/[\x00-\x1F:*?"<>|]/.test(seg));

export type EditOp = {
  action: "file" | "dir" | "rename" | "duplicate" | "delete";
  prior?: TreeNode;
  parent: string;
  title: string;
};

export type ScopeSource = Extract<PreviewSource, { source: "project" }>;

export function buildRemoteRows(rootPath: string, matches: readonly string[], query: string): FlatRow[] {
  const term = query.trim().toLowerCase();
  return matches.map((file) => {
    const name = basename(file);
    const i = name.toLowerCase().indexOf(term);
    return {
      node: { name, path: toNodePath(rootPath, file), type: "file" },
      open: false,
      depth: 0,
      directory: parentsOf(file).join("/"),
      hit: i < 0 ? null : [i, i + term.length],
    };
  });
}

export function collectExpandDirs(listNodes: readonly TreeNode[], maxDepth = 3): Set<string> {
  const dirs = new Set<string>();
  function walk(nodes: readonly TreeNode[], depth: number) {
    if (depth >= maxDepth) return;
    for (const n of nodes) {
      if (n.type === "dir") {
        dirs.add(pathKey(n.path));
        walk(n.children ?? [], depth + 1);
      }
    }
  }
  walk(listNodes, 0);
  return dirs;
}

type FilesPanelOpsDeps = {
  props: { scope: NativeScope; visible?: boolean };
  sid: number | null;
  pid: number | null;
  prefix: string;
  list: Ref<HTMLElement | undefined>;
  height: Ref<number>;
  itemSize: ComputedRef<number>;
  rows: ComputedRef<FlatRow[]>;
  opened: Ref<Set<string>>;
  selected: Ref<string>;
  rootPath: Ref<string>;
  notice: Ref<string>;
  cursor: Ref<number>;
  rev: Ref<number>;
  narrow: ComputedRef<boolean>;
  rel: (value: string) => string;
  absolute: (value: string) => string;
  isDisposed: () => boolean;
  load: () => Promise<void>;
  move: (index: number, focus?: boolean) => void;
  expand: (node: TreeNode) => Promise<void>;
  reveal: (relative: string) => Promise<void>;
  select: (value: string) => void;
  activateRow: (row: FlatRow, index: number) => void;
  closePreview: () => void;
};

export function useFilesPanelOps(deps: FilesPanelOpsDeps) {
  const {
    props, sid, pid, prefix, list, height, itemSize, rows, opened, selected, rootPath, notice,
    cursor, rev, narrow, rel, absolute, isDisposed, load, move, expand, reveal, select, activateRow, closePreview,
  } = deps;

  const edit = shallowRef<EditOp>();
  const editName = ref("");
  const editError = ref("");
  const saving = ref(false);
  const menu = shallowRef<{ x: number; y: number; row: TreeNode }>();

  function startEdit(action: EditOp["action"], row?: TreeNode) {
    if (!pid || saving.value) return;
    const value = row ? rel(row.path) : "";
    const creating = action === "file" || action === "dir";
    const parent = creating ? (row?.type === "dir" ? value : parentsOf(value).join("/")) : parentsOf(value).join("/");
    if (!creating && !value) return;
    const titles: Record<EditOp["action"], string> = {
      file: "新建文件",
      dir: "新建文件夹",
      rename: "重命名",
      duplicate: "复制到",
      delete: "移到回收站",
    };
    editName.value = creating || action === "duplicate" ? "" : basename(value);
    editError.value = "";
    edit.value = { action, prior: row, parent, title: titles[action] };
  }

  function cancelEdit() {
    if (!saving.value) {
      edit.value = undefined;
      editError.value = "";
      move(cursor.value);
    }
  }

  async function applyEdit() {
    const op = edit.value;
    if (!pid || !op || saving.value || !props.visible || props.scope.projectId !== pid || props.scope.sessionId !== sid) {
      return;
    }
    const prior = op.prior ? rel(op.prior.path) : "";
    const entered = editName.value.trim().replaceAll("\\", "/");
    const dst = [op.parent, entered].filter(Boolean).join("/");
    const isCreate = op.action === "file" || op.action === "dir";
    if ((!isCreate && !isValidRel(prior)) || (op.action !== "delete" && (!isValidRel(entered) || !isValidRel(dst)))) {
      editError.value = "请输入当前目录内的相对路径。";
      return;
    }
    const data = { session_id: sid };
    saving.value = true;
    editError.value = "";
    try {
      const outcome =
        op.action === "delete"
          ? await api.projectFileDelete(pid, {
              path: prior,
              recursive: op.prior?.type === "dir",
              permanent: false,
              ...data,
            })
          : op.action === "duplicate"
            ? await api.projectFileDuplicate(pid, { path: prior, dst, ...data })
            : op.action === "rename"
              ? await api.projectFileRename(pid, { src: prior, dst, ...data })
              : await api.projectFileCreate(pid, { path: dst, type: op.action, ...data });
      if (!outcome.ok) throw new Error("文件操作未成功");
      if (isDisposed()) return;
      const same = selected.value && pathKey(rel(selected.value)) === pathKey(prior);
      if (op.action === "delete" && (same || pathKey(rel(selected.value)).startsWith(`${pathKey(prior)}/`))) {
        selected.value = "";
      }
      if (op.action === "rename" && same) selected.value = dst;
      edit.value = undefined;
      await load();
      if (props.visible) {
        if (op.action === "delete") move(cursor.value);
        else await reveal(dst);
      }
    } catch {
      editError.value = "操作未完成，请检查路径、同名文件和写入权限。";
    } finally {
      saving.value = false;
    }
  }

  function reference(filePath: string, kind: "file" | "dir") {
    const value = slash(rel(filePath));
    if (!props.visible || props.scope.projectId !== pid || props.scope.sessionId !== sid || !isValidRel(value)) return;
    props.scope.addReference?.({ kind, value, label: basename(value) });
  }

  async function copyText(value: string) {
    const ok = await writeClipboardText(value);
    if (ok) props.scope.notify("已复制路径");
    else notice.value = "剪贴板不可用。";
  }

  async function openFolder() {
    try {
      const shell = getShellPort();
      if (!shell.canOpenPath) {
        void copyText(rootPath.value);
        return;
      }
      if (await shell.openPath(rootPath.value)) throw new Error("无法打开");
    } catch {
      notice.value = "无法打开项目目录。";
    }
  }

  function openContext(row: TreeNode, x: number, y: number) {
    if (saving.value) return;
    menu.value = { x, y, row };
  }

  const contextOptions = computed(() => {
    const m = menu.value;
    if (!m) return [];
    const row = m.row;
    const dir = row.type === "dir";
    const protectedRow = !rel(row.path);
    return [
      { key: "show", label: dir ? "展开目录" : "预览" },
      ...(props.scope.addReference
        ? [{ key: "attach", label: "引用到对话", disabled: protectedRow || !isValidRel(rel(row.path)) }]
        : []),
      { key: "ref", label: "复制相对路径" },
      { key: "absolute", label: "复制完整路径" },
      { key: "file", label: "新建文件" },
      { key: "dir", label: "新建文件夹" },
      { key: "rename", label: "重命名", disabled: protectedRow },
      { key: "duplicate", label: "复制到…", disabled: protectedRow },
      { key: "delete", label: "移到回收站…", disabled: protectedRow },
    ];
  });

  function onContextSelect(key: string) {
    const m = menu.value;
    menu.value = undefined;
    if (!m) return;
    const row = m.row;
    const dir = row.type === "dir";
    if (key === "show") {
      if (dir) void expand(row);
      else select(row.path);
      return;
    }
    if (key === "attach") {
      reference(row.path, dir ? "dir" : "file");
      return;
    }
    if (key === "ref") {
      void copyText(rel(row.path) || ".");
      return;
    }
    if (key === "absolute") {
      void copyText(row.path);
      return;
    }
    if (["file", "dir", "rename", "duplicate", "delete"].includes(key)) {
      startEdit(key as EditOp["action"], row);
    }
  }

  function onTreeKeydown(e: KeyboardEvent) {
    if (e.isComposing || e.keyCode === 229 || e.altKey || e.metaKey || e.ctrlKey) return;
    const i = cursor.value;
    const row = rows.value[i];
    const delta = Math.max(1, Math.floor(height.value / itemSize.value) - 1);
    if (!row) return;
    const node = row.node;
    switch (e.key) {
      case "ArrowDown":
        move(i + 1);
        break;
      case "ArrowUp":
        move(i - 1);
        break;
      case "Home":
        move(0);
        break;
      case "End":
        move(rows.value.length - 1);
        break;
      case "PageDown":
        move(i + delta);
        break;
      case "PageUp":
        move(i - delta);
        break;
      case "ArrowRight":
        if (node.type !== "dir") return;
        if (!row.open) void expand(node);
        else if ((rows.value[i + 1]?.depth ?? 0) > row.depth) move(i + 1);
        break;
      case "ArrowLeft":
        if (row.open) opened.value.delete(pathKey(node.path));
        else if (row.depth > 0) {
          for (let n = i - 1; n >= 0; n--) {
            if (rows.value[n].depth < row.depth) {
              move(n);
              break;
            }
          }
        }
        break;
      case "Enter":
      case " ":
        activateRow(row, i);
        break;
      case "F2":
        startEdit("rename", node);
        break;
      case "Delete":
        startEdit("delete", node);
        break;
      case "F10":
      case "ContextMenu": {
        if (e.key === "F10" && !e.shiftKey) return;
        const bounds = document.getElementById(`${prefix}-${i}`)?.getBoundingClientRect();
        if (bounds) openContext(node, bounds.left + 24, bounds.bottom);
        break;
      }
      default:
        return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  function onPanelKeydown(e: KeyboardEvent) {
    if (e.key !== "Escape" || e.defaultPrevented || e.isComposing) return;
    // 右键菜单支持 Esc 关闭并将焦点还给目录树，遵循浮层 Esc 约定。
    if (menu.value) {
      e.stopPropagation();
      e.preventDefault();
      menu.value = undefined;
      list.value?.focus({ preventScroll: true });
      return;
    }
    if (selected.value && !edit.value) {
      e.stopPropagation();
      e.preventDefault();
      closePreview();
    }
  }

  function openPath(value: string) {
    if (narrow.value) selected.value = "";
    void reveal(value);
  }

  const previewFileRel = computed(() => (selected.value ? rel(selected.value) : ""));
  const previewOptions = computed<Command[]>(() => {
    if (!selected.value) return [];
    const value = selected.value;
    const file = previewFileRel.value;
    return [
      ...(props.scope.addReference ? [{ label: "引用到对话", disabled: !isValidRel(file), use: () => reference(file, "file") }] : []),
      { label: "复制相对路径", use: () => void copyText(file) },
      { label: "复制完整路径", use: () => void copyText(absolute(value)) },
      { label: "定位文件", use: () => openPath(file) },
      { label: "重新读取", use: () => { rev.value++; } },
    ];
  });

  const deleteContent = computed(() => {
    const op = edit.value;
    if (!op || op.action !== "delete" || !op.prior) return "";
    return [rel(op.prior.path), op.prior.type === "dir" ? "包含所有子项" : "", editError.value]
      .filter(Boolean)
      .join(" · ");
  });

  function onEditNameChange(v: string) {
    editName.value = v;
    editError.value = "";
  }

  return {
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
  };
}
