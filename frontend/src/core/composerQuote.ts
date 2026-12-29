/** 已有草稿不能被主动引用替掉。仅去重末尾相同的整条引用，不修改前文或换行。 */
export function appendComposerQuote(draft: string, quote: string): string {
  if (!quote || draft === quote || draft.endsWith("\n" + quote)) return draft;
  return draft + (draft && !draft.endsWith("\n") ? "\n" : "") + quote;
}
