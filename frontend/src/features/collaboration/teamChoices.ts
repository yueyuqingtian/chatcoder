import {h} from "vue";
import type {SelectRenderLabel} from "naive-ui";
import {GLYPHS} from "../../../../client/src/components/iconkit/glyphs";
import Glyph from "../../design/atoms/Glyph.vue";
import TeamAvatar from "./TeamAvatar.vue";
import {modes,type Template} from "./team";
import type {Strategy} from "../../core/collaboration";

export const strategyNotes:Record<Strategy,string>={
  auto:"根据任务选择讨论、对比、接力或分工。",
  discuss:"成员先各自发言，再讨论分歧。",
  relay:"成员依次接手，上一步的结论会传给下一位。",
  parallel:"成员分别作答，完成前互相看不到回答。",
  orchestrated:"负责人先拟定计划，你确认后再分工。",
};
const icons:Record<Strategy,string>={
  auto:GLYPHS.thunderbolt,discuss:GLYPHS.message,relay:GLYPHS.arrowRight,
  parallel:GLYPHS.block,orchestrated:GLYPHS.partition,
};
export const modeLabel:SelectRenderLabel=(option)=>{
  const mode=modes.find(m=>m.value===option.value);
  return mode?h("span",{class:"co2-option"},[h(Glyph,{path:icons[mode.value],size:15}),mode.label]):String(option.label??"");
};
export const teamLabel=(teams:()=>Template[]):SelectRenderLabel=>(option)=>{
  const team=teams().find(t=>t.id===option.value);
  return h("span",{class:"co2-option"},[
    team?h("span",{class:"co2-stack"},team.members.slice(0,3).map(m=>h(TeamAvatar,{avatar:m.avatar,size:19}))):
      h(Glyph,{path:GLYPHS.team,size:15}),
    h("span",team?.name??String(option.label??"")),
  ]);
};
