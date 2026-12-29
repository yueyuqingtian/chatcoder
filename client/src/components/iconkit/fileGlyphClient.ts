/** 仅在第一次实际绘制文件图标时导入完整内置表。路径只做本地映射，绝不传入 import()。
 * 占位同 fileIconData.ts：Material Icon Theme（MIT，Copyright (c) 2025 Material Extensions）。
 * 这三个通用字形与原文件逐字节核对。尺寸不变，即使导入失败也能区分文件和开/合文件夹。
 */
import { createDeferredClient } from "../../../../frontend/src/core/deferredClient";
import type { glyph } from "./fileIconTable";

const placeholder = {
  "file": [16, "<path fill=\"#90a4ae\" d=\"M4.5 1.5h4.79a1 1 0 0 1 .7.29l2.72 2.72a1 1 0 0 1 .29.7V13.5a1 1 0 0 1-1 1h-7.5a1 1 0 0 1-1-1v-11a1 1 0 0 1 1-1\"/><path fill=\"#cfd8dc\" d=\"M9.5 1.75V4.5a.5.5 0 0 0 .5.5h2.75z\"/>"],
  "folder-base": [16, "<path fill=\"#8d6e63\" d=\"m6.922 3.768l-.644-.536A1 1 0 0 0 5.638 3H2a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h12a1 1 0 0 0 1-1V5a1 1 0 0 0-1-1H7.562a1 1 0 0 1-.64-.232\"/><path fill=\"#d7ccc8\" d=\"M7.5 11c-.277 0-.5.223-.5.5v2c0 .277.223.5.5.5h8c.277 0 .5-.223.5-.5v-2c0-.277-.223-.5-.5-.5Z\"/>"],
  "folder-base-open": [16, "<path fill=\"#8d6e63\" d=\"M14.483 6H4.721a1 1 0 0 0-.949.684L2 12V5h12a1 1 0 0 0-1-1H7.562a1 1 0 0 1-.64-.232l-.644-.536A1 1 0 0 0 5.638 3H2a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h11l2.403-5.606A1 1 0 0 0 14.483 6\"/><path fill=\"#d7ccc8\" d=\"M7.5 11c-.277 0-.5.223-.5.5v2c0 .277.223.5.5.5h8c.277 0 .5-.223.5-.5v-2c0-.277-.223-.5-.5-.5Z\"/>"],
} as const;
export const neutral: typeof glyph = (_name,folder,open) =>
  placeholder[folder ? (open ? "folder-base-open" : "folder-base") : "file"];
const client = createDeferredClient<typeof glyph>(async()=> (await import("./fileIconTable")).glyph);
export const observeGlyph = client.subscribe;
export const readGlyph = () => {
  const state = client.read();
  return state.phase === "ready" ? state.views : neutral;
};
