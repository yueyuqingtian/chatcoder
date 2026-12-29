import { memo, useId } from "react";
import { h } from "vue";
import { useI18n } from "../store/i18n";
import { createViews } from "./viewSlots";
import { glyph } from "./rowGlyph";
import { NaiveHost } from "../components/ui/NaiveHost";
import { WorkbenchTheme } from "../../../frontend/src/theme";
import { DividerLine, NoticeLine } from "../../../frontend/src/transcript-extras/SystemRows";

const views = createViews("workbench.transcript-system", { DividerLine, NoticeLine });
if (import.meta.hot) import.meta.hot.dispose(views.dispose);

const workflow = glyph("partition", 16, "workflow");

export const DividerPort = memo(function DividerPort(p: { label: string; kind: string; english?: string }) {
  const Line = views.useView("DividerLine");
  const id = useId();
  const en = useI18n().language === "en";
  return (
    <NaiveHost style={{ display: "contents" }}
      node={h(WorkbenchTheme, null, { default: () => h(Line, { kind: p.kind, label: en && p.english ? p.english : p.label, id, en }) })} />
  );
});

export const NoticePort = memo(function NoticePort(p: { title: string; body: string }) {
  const Notice = views.useView("NoticeLine");
  const id = useId();
  const en = useI18n().language === "en";
  return (
    <NaiveHost style={{ display: "contents" }}
      node={h(WorkbenchTheme, null, { default: () => h(Notice, { ...p, id, workflow, en }) })} />
  );
});
