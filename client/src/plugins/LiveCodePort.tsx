import { h } from "vue";
import { LiveCode } from "../../../frontend/src/plugins/liveCode";
import { highlightCodeLines } from "../components/ui/LongCode";
import { NaiveHost } from "../components/ui/NaiveHost";
import { createViews } from "./viewSlots";

const views = createViews("workbench.live-code", { body: LiveCode });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

function highlight(text: string, lang: string, done: (lines: string[] | null) => void) {
  return highlightCodeLines(text,lang,done,false);
}

// className 与 children 供宿主代码栏读取语言、复制原文；工作线程只参与显示。
export function LiveCodePort({children,language}: {children:string;language:string;className:string}) {
  const Body = views.useView("body");
  return <NaiveHost style={{display:"contents"}} node={h(Body,{text:children,language,highlight})} />;
}
