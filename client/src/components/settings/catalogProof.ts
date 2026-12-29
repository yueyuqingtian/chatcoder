import type { CatalogRow } from "../../../../frontend/src/core/inventory";

/** 两个入口使用相同的命名空间规则：只核对插件贡献且以「名称:」开头的技能和连接器。 */
export function verifyLinks(rows:readonly CatalogRow[],name:string,enabled?:boolean){
  return rows.every(s=>s.source!=="plugin"||!s.name.startsWith(name+":")
    ||(enabled!==undefined&&s.is_active===enabled));
}
