import type { GlyphKey } from "../icons";

// plan-20261213-1：项目保存的旧键和选择顺序保持稳定，图形从工作台公共线稿中取用。
export interface ProjectIconDef { key: string; label: string; glyph: GlyphKey }

export const PROJECT_ICON_DEFS: ProjectIconDef[] = [
  { key: "folder", label: "文件夹", glyph: "folder" },
  { key: "code", label: "代码", glyph: "code" },
  { key: "terminal", label: "终端", glyph: "terminal" },
  { key: "cube", label: "模块", glyph: "codeSandbox" },
  { key: "database", label: "数据库", glyph: "database" },
  { key: "cpu", label: "芯片", glyph: "deploymentUnit" },
  { key: "bug", label: "调试", glyph: "bug" },
  { key: "flask", label: "实验", glyph: "experiment" },
  { key: "rocket", label: "发布", glyph: "rocket" },
  { key: "lightning", label: "闪电", glyph: "thunderbolt" },
  { key: "globe", label: "网站", glyph: "global" },
  { key: "robot", label: "机器人", glyph: "robot" },
  { key: "brain", label: "智能", glyph: "brain" },
  { key: "puzzle", label: "插件", glyph: "appstoreAdd" },
  { key: "chart", label: "增长", glyph: "barChart" },
  { key: "coffee", label: "咖啡", glyph: "coffee" },
  { key: "martini", label: "鸡尾酒", glyph: "martini" },
  { key: "cake", label: "蛋糕", glyph: "cake" },
  { key: "game", label: "游戏", glyph: "game" },
  { key: "ghost", label: "幽灵", glyph: "ghost" },
  { key: "alien", label: "外星人", glyph: "alien" },
  { key: "cat", label: "猫咪", glyph: "cat" },
  { key: "butterfly", label: "蝴蝶", glyph: "butterfly" },
  { key: "cactus", label: "仙人掌", glyph: "cactus" },
  { key: "planet", label: "星球", glyph: "planet" },
  { key: "fire", label: "火焰", glyph: "fire" },
  { key: "sparkle", label: "灵感", glyph: "highlight" },
  { key: "crown", label: "皇冠", glyph: "crown" },
  { key: "palette", label: "调色板", glyph: "bgColors" },
  { key: "lego", label: "积木", glyph: "lego" },
];
