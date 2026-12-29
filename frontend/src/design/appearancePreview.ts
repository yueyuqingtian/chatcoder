import type {Range} from "../core/appearance";

export function pixels(value:number) {return Number(value.toFixed(2))+" px";}
export function rangeText(field:Range,value:number) {
  switch (field) {
    case "themeDepth":
    case "sidebarDepth": return Number(value.toFixed(1))+"%";
    case "chatLineHeight": return value.toFixed(2);
    case "contentMaxWidth": return value?pixels(value):"不限";
    default: return pixels(value);
  }
}
