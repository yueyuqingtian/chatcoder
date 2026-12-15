/** plan-20261213-files-unified：仅把已验证的单文件标准补丁拆为两栏；不还原未记录的上下文。 */
import type { DiffPreview } from "../../store/panel";
import { projectFile } from "./operations";

export function reviewPaths(paths: string[], selected: string, root: string) {
  const windows = /^(?:[a-z]:|[\\/]{2})/i.test(root);
  const key = (s: string) => windows ? s.toLowerCase() : s;
  const map = new Map<string, string>();
  for (const raw of paths) {
    const path = projectFile(raw, root);
    if (path) map.set(key(path), path);
  }
  if (selected && map.has(key(selected))) map.set(key(selected), selected);
  return [...map.values()];
}

export function reviewPatch(path: string, patch: string, root = ""): DiffPreview | null {
  if (!path || patch.length > 512*1024 || patch.includes("\0")) return null;
  const before: string[] = [], after: string[] = [];
  let old = 0, next = 0, hunks = 0, deleted = false;
  let oldName = "", newName = "";
  const key = (s: string) => /^(?:[a-z]:|[\\/]{2})/i.test(root) ? s.toLowerCase() : s;
  for (const row of patch.replace(/\r\n/g,"\n").split("\n")) {
    const header = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(row);
    if (header) {
      if (old || next) return null;
      if (hunks++) { before.push("⋯"); after.push("⋯"); }
      old = Number(header[1] ?? 1); next = Number(header[2] ?? 1);
      continue;
    }
    if (!hunks) {
      if (row.startsWith("+++ ") || row.startsWith("--- ")) {
        const from = row.startsWith("--- ");
        if (from ? oldName : newName) return null;
        const name = row.slice(4).split("\t")[0];
        if (name !== "/dev/null" && key(projectFile(name.replace(/^[ab]\//, ""), root)) !== key(path)) return null;
        if (from) oldName = name;
        else { newName = name; deleted = name === "/dev/null"; }
      }
      continue;
    }
    if (row === "" || row.startsWith("\\ No newline")) continue;
    if (row[0] === " " || row[0] === "-") { before.push(row.slice(1)); old--; }
    if (row[0] === " " || row[0] === "+") { after.push(row.slice(1)); next--; }
    if (old < 0 || next < 0 || ![" ","+","-"].includes(row[0])) return null;
  }
  if (oldName === "/dev/null" && before.length || deleted && after.length) return null;
  if (!hunks || old || next || !before.length && !after.length) return null;
  return { path, before:before.join("\n"), after:after.join("\n"), truncated:false, deleted,
    reason:"仅展示本轮补丁记录的片段；未记录的行不参与对比。" };
}
