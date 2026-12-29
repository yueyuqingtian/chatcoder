export const COMMAND_PRESETS = ["git *", "npm *", "pnpm *", "python *", "pip *", "docker *"];

export const MODE_TEMPLATES: Array<{
  key: string; label: string; desc: string;
  kind: "full" | "readonly" | "plan"; tools: string[]; hint: string;
}> = [
  {
    key: "readonly-analysis",
    label: "只读分析",
    desc: "只读探索与结论输出，不写盘、不执行修改类命令",
    kind: "readonly",
    tools: ["fs_read", "fs_list", "fs_grep", "codebase_search", "memory_search", "git_diff"],
    hint: "当前处于只读分析模式：只做阅读、检索与结论输出；禁止写入文件或执行修改类命令。",
  },
  {
    key: "frontend-polish",
    label: "前端改造",
    desc: "读写前端代码并跑构建 / 类型检查验证",
    kind: "full",
    tools: ["fs_read", "fs_list", "fs_grep", "fs_write", "editor_apply_diff", "multi_file_edit", "terminal_exec", "git_diff", "codebase_search", "todo_write"],
    hint: "当前处于前端改造模式：改动遵循项目既有设计语言与目录结构；改完必须跑类型检查与构建验证。",
  },
  {
    key: "release-ops",
    label: "发布运维",
    desc: "发布链路命令与脚本操作为主，少改代码",
    kind: "full",
    tools: ["fs_read", "fs_list", "fs_grep", "terminal_exec", "git_diff"],
    hint: "当前处于发布运维模式：优先排查与执行发布链路命令；任何破坏性操作前先确认当前状态与回滚方案。",
  },
];

/** plan-20261019-policy-search：工具白名单按类别分组——几十个工具平铺时，
 *  新加的工具（如 suggest_next_task）总在末尾被 MCP / 子代理工具压起来，用户找不到。 */
export const TOOL_GROUP_LABEL: Record<string, string> = {
  core: "基础能力",
  subagent: "子代理",
  mcp: "MCP 工具",
};
export const TOOL_GROUP_ORDER = ["core", "subagent", "mcp"] as const;
export const TOOL_GROUP_FILTERS = [
  { key: "all", label: "全部" },
  { key: "core", label: "基础" },
  { key: "subagent", label: "子代理" },
  { key: "mcp", label: "MCP" },
] as const;

