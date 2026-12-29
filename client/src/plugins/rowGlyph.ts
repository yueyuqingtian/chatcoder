import { GLYPHS,opticalStroke,type GlyphKey } from "../components/icons";
import { PROJECT_ICON_DEFS } from "../components/project/projectIconData";
import { projectColorVar,projectIconKey } from "../components/project/projectMeta";
const paths=new Map(PROJECT_ICON_DEFS.map(def=>[def.key,def]));
export function glyph(key:GlyphKey,size:number,name:string){
  return {d:GLYPHS[key],stroke:opticalStroke(size),size,name};
}

export function projectGlyph(icon:string|null|undefined,size:number){
  const def=paths.get(projectIconKey(icon))??PROJECT_ICON_DEFS[0];
  return glyph(def.glyph,size,"project-"+def.key);
}
export { projectColorVar };
