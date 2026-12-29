/** 角色库和分工表共用一套明确的可搜索字段与页面上限；指引不进入索引。 */
export const rolePageSize = 24;
type Text = { name: string; description: string; responsibilities: string };
type Searchable = Text & { folded: Text };

export function createRoleFilter<T>(publicText: (item: T) => Text) {
  // 缓存只跟随本页及其行生命周期；记录原字段以识别就地更新。未搜索时不创建折叠副本。
  const index = new WeakMap<Text, Searchable>();
  return (rows: T[], query: string) => {
    const term = query.trim().toLocaleLowerCase();
    if (!term) return rows;
    // 汉字与十进制编号没有大小写变化，常见中文检索不必为整个目录复制大小写折叠字符串。
    if (/^[\u4e00-\u9fff0-9 ._-]+$/u.test(term)) return rows.filter(item => {
      const role = publicText(item);
      return role.name?.includes(term) || role.description?.includes(term) || role.responsibilities?.includes(term);
    });
    return rows.filter(item => {
      const role = publicText(item);
      const { name = "", description = "", responsibilities = "" } = role;
      let cached = index.get(role);
      if (!cached || cached.name !== name || cached.description !== description ||
          cached.responsibilities !== responsibilities) {
        const folded = { name: name?.toLocaleLowerCase() ?? "", description: description?.toLocaleLowerCase() ?? "",
          responsibilities: responsibilities?.toLocaleLowerCase() ?? "" };
        cached = { name, description, responsibilities, folded };
        index.set(role, cached);
      }
      const text = cached.folded;
      return text.name.includes(term) || text.description.includes(term) || text.responsibilities.includes(term);
    });
  };
}
