/** plan-20261216-letterpress：保留中文操作名。英文不按中文等宽处理，短动词先行。 */
export function welcomeText() {
  const en = document.documentElement.dataset.lang === "en";
  return en ? {
    title: "New task", recent: "Recent tasks in this project", unnamed: "Untitled task", resume: "Resume",
    search: "Find commands", add: "Add project", models: "Manage models",
    connect: "Connect a model", connected: "Review enabled models", provider: "Add a provider, then a model",
    added: "Add another folder", open: "Open a local folder", task: "Describe a task", goal: "Type below or use an example",
    draft: "Draft now and send after setup", shortcuts: "Quick actions", show: "Show guide",
    guide: "Getting started", start: "Quick start", done: ", complete",
    step: (n: number) => "Step " + n + " of 3",
    hide: "Hide guide", later: "You can reopen the guide here.", project: "Project",
  } : {
    title: "新建任务", recent: "当前项目的最近任务", unnamed: "未命名任务", resume: "继续",
    search: "搜索命令", add: "添加项目", models: "管理模型",
    connect: "连接模型", connected: "查看已启用的模型", provider: "添加供应商并启用模型",
    added: "再添加一个文件夹", open: "打开本地文件夹", task: "描述任务", goal: "写下目标或选示例",
    draft: "可以先写草稿", shortcuts: "快捷操作", show: "展开引导",
    guide: "首次使用指引", start: "快速开始", done: "，已完成",
    step: (n: number) => "第 " + n + " 步，共 3 步",
    hide: "收起引导", later: "可在这里重新展开。", project: "当前项目",
  };
}
