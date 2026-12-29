/**
 * 轻量级国际化工具。
 * 支持 zh / en 两种语言，通过 useUiStore 的 language 字段驱动。
 * 支持参数模板插值，例如: t('sidebar.show_more', { count: 5 })
 */
import { useUiStore } from "./ui";

import { translate } from "./locale";
export { translate };

export function useI18n() {
  const language = useUiStore((s) => s.language);
  return {
    language,
    t: (key: string, params?: Record<string, string | number>) => translate(key, language, params),
  };
}
