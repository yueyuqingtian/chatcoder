/** plan-20261101-performance：长代码留给 Worker，防止解析插件先在主线程高亮一遍。 */
export function skipLongHighlight() {
  return (tree: unknown) => {
    const walk = (value: unknown) => {
      if (!value || typeof value !== "object") return;
      const node = value as { tagName?: string; value?: string; properties?: { className?: string[] }; children?: unknown[] };
      if (node.tagName === "code" && node.children?.some((child) =>
        typeof child === "object" && child != null && "value" in child && typeof child.value === "string" && child.value.length > 12000)) {
        node.properties ??= {};
        node.properties.className = [...(node.properties.className ?? []), "no-highlight"];
      }
      node.children?.forEach(walk);
    };
    walk(tree);
  };
}
