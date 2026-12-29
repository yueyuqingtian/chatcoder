import type { TreeNode } from "../../api/client";

/** 文件扩展名 -> Monaco 语言 ID 映射（后端只返回扩展名，这里兜底转换）。 */
const EXT_LANG_MAP: Record<string, string> = {
  py: "python", pyw: "python",
  js: "javascript", jsx: "javascript", mjs: "javascript", cjs: "javascript",
  ts: "typescript", tsx: "typescript", mts: "typescript", cts: "typescript",
  java: "java", kt: "kotlin", kts: "kotlin",
  css: "css", scss: "scss", less: "less",
  html: "html", htm: "html", xml: "xml", svg: "xml",
  json: "json", jsonc: "json",
  md: "markdown", markdown: "markdown",
  sh: "shell", bash: "shell", zsh: "shell",
  yml: "yaml", yaml: "yaml",
  sql: "sql", go: "go", rs: "rust", rb: "ruby", php: "php",
  c: "c", h: "c", cpp: "cpp", cc: "cpp", cxx: "cpp", hpp: "cpp",
  cs: "csharp", swift: "swift", dart: "dart",
  vue: "html", svelte: "html",
  dockerfile: "dockerfile",
};

/** 将后端返回的 language（扩展名或语言 id）归一化为 Monaco 语言 id。 */
function toMonacoLang(lang: string | null, filename: string): string {
  if (!lang) {
    const ext = filename.split(".").pop()?.toLowerCase() ?? "";
    return EXT_LANG_MAP[ext] ?? "plaintext";
  }
  const l = lang.toLowerCase();
  if (EXT_LANG_MAP[l]) return EXT_LANG_MAP[l];
  return l;
}

/** 路径比较键：统一斜杠与大小写（Windows 路径不区分大小写；预览路径可能来自智能体，大小写未必与磁盘一致） */
const pathKey = (p: string): string => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();

/** plan-20261121-file-tree-settings：浅层响应只更新所读目录，未预读的后代沿用已加载内容。 */
function replaceChildren(nodes: TreeNode[], path: string, children: TreeNode[]): TreeNode[] {
  const key = pathKey(path);
  return nodes.map((node) => {
    if (pathKey(node.path) === key) {
      const cached = new Map(node.children?.map((child) => [pathKey(child.path), child.children]));
      return {
        ...node,
        children: children.map((child) => child.type === "dir" && child.children == null
          ? { ...child, children: cached.get(pathKey(child.path)) }
          : child),
      };
    }
    if (!node.children?.length) return node;
    const updated = replaceChildren(node.children, path, children);
    return updated.some((child, index) => child !== node.children?.[index]) ? { ...node, children: updated } : node;
  });
}

/** 刷新提交前补齐已展开但未预读的分支，避免短暂用残缺的树替换当前视图。 */
async function fillExpandedDirectories(
  root: TreeNode,
  expanded: ReadonlySet<string>,
  read: (path: string) => Promise<TreeNode[]>,
  isCurrent: () => boolean,
  skipped: Set<string>,
) {
  const queue = [root];
  for (let next = 0; next < queue.length && isCurrent();) {
    const batch = queue.slice(next, next + 6);
    next += batch.length;
    await Promise.all(batch.map(async (node) => {
      const key = pathKey(node.path);
      if (node.type !== "dir" || !expanded.has(key)) return;
      if (node.children == null && !skipped.has(key)) {
        try { node.children = await read(node.path); }
        catch { skipped.add(key); }
      }
      for (const child of node.children ?? []) {
        if (child.type === "dir" && expanded.has(pathKey(child.path))) queue.push(child);
      }
    }));
  }
}

/** 项目内相对路径：预览路径可能是绝对路径（目录树点开）、也可能是相对路径（任务摘要 / 引用点开），统一成相对项目根的形式 */
function relativeTo(root: string, p: string): string {
  const norm = p.replace(/\\/g, "/").replace(/^\.\//, "");
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
  if (r && norm.toLowerCase().startsWith(r.toLowerCase() + "/")) return norm.slice(r.length + 1);
  return norm;
}

/** 相对路径 → 目录树节点路径（树节点路径是后端给的绝对路径） */
function toNodePath(root: string, rel: string): string {
  if (/^([A-Za-z]:\/|\/)/.test(rel)) return rel;
  const r = root.replace(/\\/g, "/").replace(/\/+$/, "");
  return r ? `${r}/${rel}` : rel;
}

/** 文件的所有祖先目录（节点路径），用于展开定位 */
function ancestorNodePaths(root: string, rel: string): string[] {
  const parts = rel.split("/").filter(Boolean);
  const out: string[] = [];
  for (let i = 1; i < parts.length; i++) out.push(toNodePath(root, parts.slice(0, i).join("/")));
  return out;
}

/** 扁平化后的一行（虚拟滚动的最小单位） */
interface FlatRow {
  node: TreeNode;
  depth: number;
  open: boolean;
  directory?: string;
  /** 过滤命中的字符区间（用于高亮） */
  hit: [number, number] | null;
}

const ROW_H = 30;

const RESULT_H = 46;

/** 面板窄于此值时，目录树与预览不再并排（各 200px 上下的代码预览根本放不下）：打开预览就占满面板，用「返回」回到目录树 */
const NARROW_PX = 540;

/** 面板宽于此值（典型为全屏）时，目录树即使没有预览也只占侧栏宽度，不让文件名横跨整个屏幕 */
const WIDE_PX = 960;

/** 打开预览时目录树是否收起（plan-20261016-ux 问题 10：按需腾出预览空间；记住用户选择） */
const TREE_COLLAPSED_KEY = "chatcoder.ft.treeCollapsed";

function loadTreeCollapsed(): boolean {
  try { return localStorage.getItem(TREE_COLLAPSED_KEY) === "1"; } catch { return false; }
}

/** 把目录树按展开状态（及过滤词）压平成行列表。
 *  过滤：文件名命中的文件、含命中后代的目录保留；有命中后代的目录强制展开；
 *  仅目录名自己命中时按用户的展开状态决定是否展示其子项。 */
function flatten(nodes: TreeNode[], openPaths: Set<string>, query: string): FlatRow[] {
  const out: FlatRow[] = [];
  const q = query.trim().toLowerCase();
  if (!q) {
    const walk = (list: TreeNode[], depth: number) => {
      for (const n of list) {
        const isDir = n.type === "dir";
        const open = isDir && openPaths.has(pathKey(n.path));
        out.push({ node: n, depth, open, hit: null });
        if (open && n.children) walk(n.children, depth + 1);
      }
    };
    walk(nodes, 0);
    return out;
  }
  const rangeOf = (name: string): [number, number] | null => {
    const i = name.toLowerCase().indexOf(q);
    return i >= 0 ? [i, i + q.length] : null;
  };
  const walkFiltered = (list: TreeNode[], depth: number): FlatRow[] => {
    const rows: FlatRow[] = [];
    for (const n of list) {
      const hit = rangeOf(n.name);
      if (n.type !== "dir") {
        if (hit) rows.push({ node: n, depth, open: false, hit });
        continue;
      }
      const child = walkFiltered(n.children ?? [], depth + 1);
      if (child.length > 0) {
        rows.push({ node: n, depth, open: true, hit });
        for (const row of child) rows.push(row);
      } else if (hit) {
        const open = openPaths.has(pathKey(n.path));
        rows.push({ node: n, depth, open, hit });
        if (open && n.children) {
          const all = (l: TreeNode[], d: number) => {
            for (const c of l) {
              const o = c.type === "dir" && openPaths.has(pathKey(c.path));
              rows.push({ node: c, depth: d, open: o, hit: null });
              if (o && c.children) all(c.children, d + 1);
            }
          };
          all(n.children, depth + 1);
        }
      }
    }
    return rows;
  };
  return walkFiltered(nodes, 0);
}

export {
    NARROW_PX, RESULT_H, ROW_H, TREE_COLLAPSED_KEY, WIDE_PX, ancestorNodePaths, fillExpandedDirectories,
    flatten, loadTreeCollapsed, pathKey, relativeTo, replaceChildren, toMonacoLang, toNodePath,
  };
export type { FlatRow };
