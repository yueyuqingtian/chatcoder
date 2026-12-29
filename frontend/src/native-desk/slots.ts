import {ref} from "vue";
import type {SlotChoice} from "../plugins/localExtensions";

const key="chatcoder.plugin-overrides",slot="empty-state";
const base="builtin.empty-state",classic="reviewed.classic-start";
function saved():Record<string,unknown>|null{
  try{
    const value=JSON.parse(localStorage.getItem(key)??"{}");
    return value&&typeof value==="object"&&!Array.isArray(value)?value:null;
  }catch{return null;}
}
function current(){
  const value=saved()?.[slot];
  return typeof value==="string"?value:base;
}
const selection=ref(current());
export function classicHome(){return selection.value===classic;}
export function homeChoices():SlotChoice[]{
  const id=selection.value;
  return [{
    label:"新任务首页",slot,active:classicHome()?classic:base,
    pending:id!==base&&id!==classic?id.slice(0,120):undefined,
    modules:[
      {id:base,name:"新任务首页",description:"显示项目、年度用量和常用任务快捷入口。"},
      {id:classic,name:"经典首页",description:"显示项目、输入框和用量。按 Ctrl+K 查找命令。"},
    ],
    choose(next){
      if(next!==base&&next!==classic)return false;
      selection.value=next;
      const obj=saved();
      if(!obj)return false;
      if(next===base)delete obj[slot];else obj[slot]=next;
      try{localStorage.setItem(key,JSON.stringify(obj));}catch{return false;}
      return true;
    },
  }];
}
