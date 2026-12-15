/** plan-20261213-1：项目配色由用户选择，文件夹、终端等轮廓与导航和工具栏一致。 */
import { IconGlyph } from "../icons";
import { memo } from "react";
import { PROJECT_ICON_DEFS } from "./projectIconData";
import { projectColorVar, projectIconKey } from "./projectMeta";

const DEF_BY_KEY = new Map(PROJECT_ICON_DEFS.map((d) => [d.key, d]));

export const ProjectIcon = memo(function ProjectIcon({ icon, color, size = 16, tile = false, tileSize, mono = false, className }: {
  icon?: string | null;
  color?: string | null;
  size?: number;
  /** 块状（项目色淡底的圆角方块），用于名称输入框左侧 / 选择器预览 */
  tile?: boolean;
  tileSize?: number;
  /** plan-20261025-shell（需求 3）：单色线稿（取宿主文字色），用于图标选择器里未选中的格子 */
  mono?: boolean;
  className?: string;
}) {
  const def = DEF_BY_KEY.get(projectIconKey(icon)) ?? PROJECT_ICON_DEFS[0];
  const box = tile ? (tileSize ?? Math.round(size * 1.75)) : size;
  return (
    <span
      className={"proj-ic" + (tile ? " is-tile" : "") + (mono ? " is-mono" : "") + (className ? ` ${className}` : "")}
      style={{ ...(mono ? {} : { ["--proj-c" as string]: projectColorVar(color) }), width: box, height: box }}
      aria-hidden
    >
      <IconGlyph glyph={def.glyph} name={`project-${def.key}`} size={size} />
    </span>
  );
});
