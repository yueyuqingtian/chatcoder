/** 旧壳和 Vue 共享延迟加载的内置表，保留原有名称解析导出。 */
import { memo, useSyncExternalStore } from "react";
import { observeGlyph, readGlyph } from "./fileGlyphClient";
export { baseName } from "./fileNames";
export { fileIconKey, folderIconKey } from "./fileIconTable";

interface FileIconProps {
  /** 文件名或路径（只看末段） */
  name: string;
  size?: number;
  /** 作为文件夹渲染 */
  folder?: boolean;
  /** 文件夹展开态 */
  open?: boolean;
  className?: string;
}

export const FileIcon = memo(function FileIcon({ name, size = 16, folder = false, open = false, className }: FileIconProps) {
  const render = useSyncExternalStore(observeGlyph,readGlyph,readGlyph);
  const [box,body] = render(name,folder,open);
  return (
    <span className={"file-ic" + (className ? ` ${className}` : "")} style={{ width: size, height: size }} aria-hidden>
      <svg viewBox={`0 0 ${box} ${box}`} width={size} height={size} dangerouslySetInnerHTML={{ __html: body }} />
    </span>
  );
});
