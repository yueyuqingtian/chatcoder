import type { InstKind,Row } from "../../../client/src/components/settings/InstalledPanel.shared";
import type { SkillOut,McpServerOut } from "../../../client/src/api/client";
export type {InstKind,Row};

export type CatalogRow={
  id:number;name:string;display_name:string|null;description:string|null;is_active:boolean;
  source:string;auto_load?:boolean;transport?:string;meta:{market_icon_url:string}|null;
};
export function inventory(items:(SkillOut|McpServerOut)[]):CatalogRow[]{
  return items.map(item=>{
    const {id,name,display_name,description,is_active,source}=item;
    const link=iconURL(item.meta?.market_icon_url);
    return {id,name,display_name,description,is_active,source,
      ...("auto_load" in item?{auto_load:item.auto_load}:{}),
      ...("transport" in item?{transport:item.transport}:{}),
      meta:link?{market_icon_url:link}:null};
  });
}
export function iconURL(input:unknown){
  if(typeof input!=="string"||!input.startsWith("https://"))return "";
  try{
    const url=new URL(input);
    if(url.protocol!=="https:"||url.password||url.username)return "";
    return url.href;
  }catch{return "";}
}
export function connectionLabel(row:Pick<McpServerOut,"url"|"command"|"transport">){
  if(row.url){
    try{
      const url=new URL(row.url);
      if(["http:","https:","ws:","wss:"].includes(url.protocol))return url.origin;
    }catch{/* 地址含自定义参数时不把原文带入详情。 */}
  }
  if(row.command&&/^[\w.\-/\\:]+$/.test(row.command))return row.command;
  return row.transport;
}
export function groupPage(groups:[string,Row[]][],current:number,size=24){
  let skip=Math.max(0,current-1)*size,take=size;
  const result:[string,Row[]][]=[];
  for(const [title,rows] of groups){
    if(skip>=rows.length){skip-=rows.length;continue;}
    const page=rows.slice(skip,skip+take);
    if(page.length)result.push([title,page]);
    take-=page.length;skip=0;
    if(!take)break;
  }
  return result;
}

export interface InventoryView{
  selection:"all"|InstKind;
  tabs:{key:"all"|InstKind;label:string;n:number}[];
  source:string;sources:string[];query:string;
  groups:[string,Row[]][];
  busy:boolean;loading:boolean;issues:number;count:number;installed:number;dsh:number;
}
export type AddAction="plugin"|"skill"|"connector"|"repository"|"scanSkills"|"scanMcp"|"refresh";
export interface InventoryActions{
  filter(v:InventoryView["selection"]):void;
  source(v:string):void;query(v:string):void;
  open(row:Row):void;remove(row:Row):void;configure(row:Row):void;stop(row:Row):void;
  toggle(row:Row):void;add(value:AddAction):void;market():void;
  target(el:HTMLElement|null):void;
}
