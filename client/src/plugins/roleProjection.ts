import type { CollabRole } from "../components/collaboration/model";
import { glyph } from "./rowGlyph";
import type { Role, SymbolName } from "../../../frontend/src/room-roles/shared";

/** 搜索、目录和分工网格只接收可展示字段。执行指引仅在打开内置编辑器时读取。 */
export function describeRole(item: CollabRole): Role {
  const { key, name, description, responsibilities, color } = item;
  const tone = ["info", "accent", "success", "warning"].includes(color) ? color : "neutral";
  return { key, name, description, responsibilities, color, tone, builtIn: item.is_builtin, canPlan: item.can_plan };
}

export const symbol=(name:SymbolName,size:number)=>name==="right"?
  {d:"M9 18 15 12 9 6",stroke:1.75,size,name:"chevron-right"}:glyph(name,size,name);
