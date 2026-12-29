import { useLayoutEffect, useMemo, useRef, useSyncExternalStore } from "react";
import { h } from "vue";
import { GLYPHS, IconBookOpen, IconGitBranch, IconCheckCircle } from "../icons";
import { NaiveHost } from "../ui/NaiveHost";
import { installGroup } from "../../../../frontend/src/core/plugins";
import { QuickDrafts } from "../../../../frontend/src/plugins/taskStarters";
import { Button, Tooltip } from "../ui";
import { useUiStore } from "../../store/ui";

const entry = installGroup("workbench.task-starters", { templates: QuickDrafts });
if (import.meta.hot) import.meta.hot.dispose(entry.dispose);
const native = typeof location !== "undefined" && new URLSearchParams(location.search).get("legacy") !== "1";

const starters = [
  { name: "了解项目", icon: IconBookOpen, path: GLYPHS.read, prompt: "帮我梳理项目结构、主要入口和本地启动步骤。" },
  { name: "审查改动", icon: IconGitBranch, path: GLYPHS.branches, prompt: "帮我审查当前未提交的改动，按影响列出可能的问题和改进建议。" },
  { name: "补充测试", icon: IconCheckCircle, path: GLYPHS.checkCircle, prompt: "根据当前改动找出未覆盖的边界情况，补充相应的测试。" },
];

const englishStarters = [
  { name: "Explore project", icon: IconBookOpen, path: GLYPHS.read, prompt: "Explain the project structure, entry points, and how to run it locally." },
  { name: "Review changes", icon: IconGitBranch, path: GLYPHS.branches, prompt: "Review uncommitted changes. List potential issues and improvements in order of impact." },
  { name: "Add tests", icon: IconCheckCircle, path: GLYPHS.checkCircle, prompt: "Find edge cases missing from the current test coverage and add tests for them." },
];

export function TaskStarters({ onPick }: { onPick: (prompt: string) => void }) {
  const en = useUiStore((s) => s.language === "en");
  useSyncExternalStore(entry.subscribe, entry.version, entry.version);
  const View = native && entry.get("templates");
  const items = en ? englishStarters : starters;
  const label = en ? "Task suggestions" : "快捷填入任务";
  const pick = useRef(onPick);
  useLayoutEffect(() => { pick.current = onPick; }, [onPick]);
  // plan-20261216-qa-onboarding：输入每个字时不再重建示例按钮；只开放填入预置文案，不包含发送能力。
  const node = useMemo(() => View && h(View, {
    label, hint: en ? "Insert example" : "填入示例", draftOnly: en ? "Insert without sending" : "仅填入，不发送",
    items: items.map(({ name, path, prompt }) => ({ name, path, prompt, choose: () => pick.current(prompt) })),
  }), [View, label, en, items]);
  if (node) return <NaiveHost className="wb-pass" node={node} />;
  return (
    <div className="es-starters" role="group" aria-label={label}>
      {items.map(({ name, icon: Icon, prompt }) => (
        <Tooltip key={name} content={prompt} side="top">
          <Button type="button" size="sm" variant="outline" icon={<Icon size={14} />}
            onClick={() => onPick(prompt)}>{name}</Button>
        </Tooltip>
      ))}
    </div>
  );
}
