import { h, type VNode } from "vue";
import FilesToolbar from "../features/inspector/FilesToolbar.vue";
import FilesTreeRows from "../features/inspector/FilesTreeRows.vue";
import FilesPreviewHead from "../features/inspector/FilesPreviewHead.vue";
import FilesCreateModal from "../features/inspector/FilesCreateModal.vue";
import "./files.css";

export type Command = { label: string; use: () => void; active?: boolean; disabled?: boolean };
export type Scope = "tree" | "path" | "content";

export interface Toolbar {
  root: string;
  remote: boolean;
  active: boolean;
  hidden: boolean;
  filter: string;
  extension: string;
  scope: Scope;
  newFile(): void;
  newFolder(): void;
  locate(): void;
  hiddenItems(): void;
  expand(): void;
  collapse(): void;
  refresh(): void;
  openRoot(): void;
  changeScope(v: Scope): void;
  changeExtension(v: string): void;
  changeFilter(v: string): void;
}

export interface FileRow {
  path: string;
  id: string;
  dir: boolean;
  open: boolean;
  selected: boolean;
  depth: number;
  name: string;
  folder?: string;
  hit: [number, number] | null;
  cursor: boolean;
  mark?: string;
  offset: number;
  editing: boolean;
  delay?: number;
  icon?: () => VNode;
  activate(): void;
  context(x: number, y: number): void;
}

export interface TreeRows {
  viewport: FileRow[];
  menuOpen: boolean;
  rowHeight: number;
  height: number;
  remote: boolean;
  value: string;
  error: string;
  busy: boolean;
  type(v: string): void;
  save(): void;
  cancel(): void;
}

export interface Preview {
  narrow: boolean;
  collapsed: boolean;
  deleted: boolean;
  file: string;
  path: string;
  icon?: () => VNode;
  options: Command[];
  external?: () => void;
  mode?: "diff" | "content";
  switchMode(mode: "diff" | "content"): void;
  review?: { index: number; total: number; show: (index: number) => void };
  close(): void;
  toggle(): void;
  parents: string[];
  locate(path: string): void;
}

export interface CreateFile {
  title: string;
  parent: string;
  value: string;
  busy: boolean;
  error: string;
  cancel(): void;
  save(): void;
  change(value: string): void;
}

// 兼容旧 client React 壳的 VNode 工厂接口，实际界面全部由纯 Vue SFC 渲染。
export function toolbar(s: Toolbar) {
  return h(FilesToolbar, s);
}

export function treeRows(tree: TreeRows) {
  return h(FilesTreeRows, tree);
}

export function previewHead(s: Preview) {
  return h(FilesPreviewHead, s);
}

export function createFields(s: CreateFile) {
  return h(FilesCreateModal, s);
}
