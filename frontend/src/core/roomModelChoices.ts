type Entry = {
  value: string; label: string; selectedLabel?: string; disabled?: boolean; hint?: string;
  group?: { key: string; label: string };
};
type Item = { label: string; value: string; selectedLabel: string; disabled?: boolean; search: string };
type Category = { type: "group"; key: string; label: string; children: Item[] };

/** 显示名可重复，始终按实际模型 ID 选择；组键用供应商标识而不是组名。 */
export function indexRoomModels(rows: readonly Entry[]) {
  const choices: (Item | Category)[] = [];
  const groups = new Map<string, Category>();
  const byId = new Map<string, Item>();
  for (const { value, label, selectedLabel = label, group, disabled, hint } of rows) {
    if (!value || byId.has(value)) continue;
    const search = [selectedLabel, label, group?.label, value, hint].join(" ").toLocaleLowerCase();
    const item = { value, label: hint ? label + " · " + hint : label, selectedLabel, disabled, search };
    byId.set(value, item);
    if (!group) choices.push(item);
    else {
      let block = groups.get(group.key);
      if (!block) {
        block = { type: "group", key: "provider:" + group.key, label: group.label, children: [] };
        groups.set(group.key, block);
        choices.push(block);
      }
      block.children.push(item);
    }
  }
  return { choices, byId };
}
