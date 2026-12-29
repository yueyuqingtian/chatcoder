/** DSH WebBootGraph：按已审核、预先链接的模块表核对调度。
 * URL 只作文本标识，从不获取、导入、拼接或执行该地址的内容。
 * 两阶段只决定工厂登记，不替代 WebKernel 的依赖就绪检查。
 */
import type { ClientPlugin } from "./slots";

type JsonObject = Record<string, unknown>;
const record = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= 4096 && !/[\u0000-\u001f]/.test(value);
const combo = (value: unknown): value is string =>
  text(value) && /^(?:\.\/)?plugins\/[^\s\\#]+$/.test(value) && !value.split("/").includes("..");

interface LocalAsset { plugin: ClientPlugin; rev: string; url: string }
interface StaticPublication {
  rev: string;
  release?: { version: string; commit?: string };
  linked: readonly LocalAsset[];
  platform?: readonly string[];
}

function sameRelease(input: unknown, expected: StaticPublication["release"]) {
  if (expected === undefined) return input === undefined;
  return record(input) && text(input.version) && input.version === expected.version &&
    input.commit === expected.commit;
}

function verifyRequests(input: unknown, expected: readonly string[] | undefined) {
  const names = input === undefined ? [] : input;
  if (!Array.isArray(names) || names.length !== (expected?.length ?? 0) ||
      !names.every((id, i) => text(id) && expected?.[i] === id) || new Set(names).size !== names.length)
    throw new Error("模块请求与审核记录不符");
}

export function scheduleReviewed(input: unknown, approved: StaticPublication) {
  if (!record(input) || !text(input.rev) || input.rev !== approved.rev ||
      !sameRelease(input.release, approved.release)) throw new Error("发布标识已变，请重新载入");
  const source = new Map(approved.linked.map(a => [a.plugin.manifest.name, a]));
  if (source.size !== approved.linked.length || source.size > 512 ||
      !Array.isArray(input.entries) || input.entries.length !== source.size ||
      !Array.isArray(input.batches) || input.batches.length > source.size)
    throw new Error("模块表或批次数量无效");

  const seen = new Set<string>();
  const providers = new Set(approved.platform ?? []);
  for (const row of input.entries) {
    if (!record(row) || !text(row.id) || seen.has(row.id)) throw new Error("条目无效或重复");
    const local = source.get(row.id);
    if (!local || !text(row.rev) || row.rev !== local.rev || !combo(row.url) || row.url !== local.url)
      throw new Error("条目未登记或已改变");
    if (row.isolation !== undefined || row.config !== undefined)
      throw new Error("当前静态适配器不处理隔离脚本、样式及动态配置");
    const meta = local.plugin.manifest.dsh.client;
    if (meta.platform !== "web" ||
        (row.immediately !== undefined && typeof row.immediately !== "boolean") ||
        !!row.immediately !== !!meta.immediately) throw new Error("条目阶段不一致");
    verifyRequests(row.inject, meta.inject);
    verifyRequests(row.external, meta.external);
    for (const dependency of meta.inject ?? []) {
      if (!source.has(dependency)) throw new Error("缺少依赖：" + dependency);
    }
    for (const dependency of meta.external ?? []) {
      if (!providers.has(dependency)) throw new Error("外部模块未提供或顺序错误：" + dependency);
    }
    for (const id of local.plugin.provides ?? [row.id]) {
      if (providers.has(id)) throw new Error("重复模块：" + id);
      providers.add(id);
    }
    seen.add(row.id);
  }

  const phases = { bootstrap: [] as ClientPlugin[], application: [] as ClientPlugin[] };
  const registered = new Set<string>();
  const batches = new Set<string>();
  for (const descriptor of input.batches) {
    if (!record(descriptor) || !text(descriptor.rev) || !combo(descriptor.url) ||
        !Array.isArray(descriptor.entries) || !descriptor.entries.length ||
        descriptor.entries.length > source.size || batches.has(descriptor.url) ||
        (descriptor.phase !== "bootstrap" && descriptor.phase !== "application"))
      throw new Error("批次无效");
    batches.add(descriptor.url);
    for (const id of descriptor.entries) {
      const local = text(id) && source.get(id);
      if (!local || registered.has(id)) throw new Error("批次包含未批准或重复条目");
      const first = !!local.plugin.manifest.dsh.client.immediately;
      if (first !== (descriptor.phase === "bootstrap")) throw new Error("条目不属于当前阶段");
      phases[descriptor.phase].push(local.plugin);
      registered.add(id);
    }
  }
  if (registered.size !== source.size) throw new Error("批次未覆盖所有条目");
  return Object.freeze([...phases.bootstrap, ...phases.application]);
}
