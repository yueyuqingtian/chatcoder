import { useSyncExternalStore } from "react";
import { h } from "vue";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { ReadCode, type CodePreview } from "../../../frontend/src/transcript-extras/ReadCode";
import { NaiveHost } from "../components/ui/NaiveHost";
import { baseName } from "../components/iconkit/fileNames";
import { observeGlyph, readGlyph } from "../components/iconkit/fileGlyphClient";
import { GLYPHS } from "../components/icons";
import { useUiStore } from "../store/ui";
import { notify } from "../store/toast";
import { createViews } from "./viewSlots";

const views=createViews("workbench.code-preview",{ReadCode});
if(import.meta.hot)import.meta.hot.dispose(views.dispose);
type Props=Pick<CodePreview,"text"|"path"|"highlight">;

/** UI 不直接访问宿主剪贴板、偏好或图标库。原文保留文件头、行号、CRLF 和范围说明。 */
export function CodeReader(p:Props) {
  const Read=views.useView("ReadCode");
  const wrap=useUiStore(s=>s.codeWordWrap);
  const setPrefs=useUiStore(s=>s.setPrefs);
  const render=useSyncExternalStore(observeGlyph,readGlyph,readGlyph);
  const [box,icon]=render(p.path,false,false);
  const model:CodePreview={
    ...p,wrap,name:baseName(p.path),box,icon,copyIcon:GLYPHS.copy,
    toggle:()=>setPrefs({codeWordWrap:!wrap}),
    async copy(en){
      try {
        await navigator.clipboard.writeText(p.text);
        notify.success(en?"Copied full content":"已复制完整内容");
      } catch {
        notify.error(en?"Could not access clipboard":"复制失败：剪贴板不可用");
      }
    },
  };
  return <NaiveHost className="cv" data-reading="vue" node={
    h(WorkbenchTheme,null,{default:()=>h(Read,{model})})
  }/>;
}
