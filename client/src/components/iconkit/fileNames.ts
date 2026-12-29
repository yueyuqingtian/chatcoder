/** 取路径末段（兼容 \\ 与 /） */
export function baseName(path: string): string {
  const clean = path.replace(/\\/g, "/").replace(/\/+$/, "");
  const i = clean.lastIndexOf("/");
  return i < 0 ? clean : clean.slice(i + 1);
}

/** 项目别名优先；根目录和多个尾分隔符也要能显示。路径仍用于实际打开与悬停。 */
export function projectCaption(project:{name?:string|null;path:string}):string{
  return project.name?.trim() || baseName(project.path) || project.path;
}

