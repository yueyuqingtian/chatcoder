/** 设置页只接收选择器必要的公开字段，不转发供应商连接、配置或账号对象。 */
export type SettingModel = {
  id: number; name: string; providerId: number | null; providerName: string; rank: number;
  available: boolean; showCredits: boolean; labels: string[]; reasoning_efforts: string[];
};

export interface SettingsModelPort {
  models(signal: AbortSignal): Promise<SettingModel[]>;
  credits(id: number): Promise<number | null>;
  manage(): void;
}

export function selectedLabel(rows: SettingModel[], id: number | null, inherit: string) {
  if (id == null) return inherit;
  const found = rows.filter(item => item.id === id);
  if (found.length !== 1) return "模型暂不可用（#" + id + "）";
  const current = found[0];
  const other = rows.some(row => row.available && row.providerId !== current.providerId &&
    row.providerName === current.providerName);
  const provider = current.providerName + (other && current.providerId != null ? " · #" + current.providerId : "");
  return (current.available ? "" : "暂不可用 · ") + (provider ? provider + "/" : "") + current.name;
}

export type ProviderChoice = {
  value: string; label: string; count: number; creditId: number | null;
};
type Choice = {
  id: number; provider: string; name: string; title: string; labels: string[]; text: string;
};

/** 在显示选择器时建一次索引；同名不同 id 的供应商分列，禁用/含糊目标均不作为可写项。 */
export function indexSettingsModels(rows: SettingModel[]) {
  const seen = new Set<number>(), collisions = new Set<number>();
  for (const row of rows) {
    if (seen.has(row.id)) collisions.add(row.id);
    seen.add(row.id);
  }
  const allowed = rows.filter(row => row.available && Number.isSafeInteger(row.id) && row.id > 0 &&
    !collisions.has(row.id) && !!row.name.trim()).sort((a, b) =>
    a.rank - b.rank || (a.providerId ?? 0) - (b.providerId ?? 0) ||
    a.name.localeCompare(b.name) || a.id - b.id);
  const source = (row: SettingModel) => row.providerId == null ? "independent" : String(row.providerId);
  const providers = new Map<string, ProviderChoice>();
  const names = new Map<string, number>();
  for (const row of allowed) {
    const key = source(row);
    const present = providers.get(key);
    if (present) {
      ++present.count;
      continue;
    }
    const label = row.providerName || "独立模型";
    providers.set(key, { value: key, label, count: 1,
      creditId: row.showCredits && row.providerId && row.providerId > 0 ? row.providerId : null });
    names.set(label, (names.get(label) ?? 0) + 1);
  }
  for (const entry of providers.values()) {
    if ((names.get(entry.label) ?? 0) > 1) entry.label += " · #" + entry.value;
  }
  const byId = new Map<number, Choice>();
  for (const row of allowed) {
    const provider = source(row);
    const group = providers.get(provider)!;
    const title = group.label + "/" + row.name;
    const text = [title, ...row.labels].join(" ").toLocaleLowerCase();
    byId.set(row.id, { id: row.id, provider, name: row.name, title, labels: row.labels, text });
  }
  const choices = [...byId.values()];
  function search(provider: string, query: string) {
    const parts = query.trim().toLocaleLowerCase().split(/\s+/).filter(Boolean);
    if (!provider && !parts.length) return choices;
    return choices.filter(item => (!provider || item.provider === provider) &&
      parts.every(part => item.text.includes(part)));
  }
  return { providers, byId, choices, search };
}

/** 兼容两端以 0 / 空串表示“跟随”。缺字段不能冒充明确清空的保存回执。 */
type ExplainFields = { approval_explain_model_id?: number | null; approval_explain_reasoning_effort?: string | null };
export function explanationConfirmed(patch: ExplainFields, saved?: ExplainFields | null) {
  if (!saved) return false;
  if (patch.approval_explain_model_id !== undefined) {
    const id = saved.approval_explain_model_id;
    if ((id === 0 ? null : id) !== patch.approval_explain_model_id) return false;
  }
  if (patch.approval_explain_reasoning_effort !== undefined) {
    const level = saved.approval_explain_reasoning_effort;
    if ((level === "" ? null : level) !== patch.approval_explain_reasoning_effort) return false;
  }
  return true;
}
