import { IconBookOpen, IconGitBranch, IconCheckCircle } from "../icons";
import { Button, Tooltip } from "../ui";

const starters = [
  { name: "了解项目", icon: IconBookOpen, prompt: "帮我梳理项目结构、主要入口和本地启动步骤。" },
  { name: "审查改动", icon: IconGitBranch, prompt: "帮我审查当前未提交的改动，按影响列出可能的问题和改进建议。" },
  { name: "补充测试", icon: IconCheckCircle, prompt: "根据当前改动找出未覆盖的边界情况，补充相应的测试。" },
];

export function TaskStarters({ onPick }: { onPick: (prompt: string) => void }) {
  return (
    <div className="es-starters" role="group" aria-label="快捷填入任务">
      {starters.map(({ name, icon: Icon, prompt }) => (
        <Tooltip key={name} content={prompt} side="top">
          <Button type="button" size="sm" variant="outline" icon={<Icon size={14} />}
            onClick={() => onPick(prompt)}>{name}</Button>
        </Tooltip>
      ))}
    </div>
  );
}
