/** 导入前先检查整批结构。不要把原始 JSON、路径或配置片段拼进错误。 */
type Dict = Record<string, unknown>;
type Connector = {
  name: string;
  transport: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  is_active: false;
};
type Check = { ok: true; rows: Connector[] } | { ok: false; error: string };

function object(value: unknown): value is Dict {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readConnectors(source: string): Check {
  let parsed: unknown;
  try {
    parsed = JSON.parse(source);
  } catch {
    return { ok: false, error: "JSON 格式有误，请检查引号、括号和逗号。" };
  }
  const table = object(parsed) && "mcpServers" in parsed ? parsed.mcpServers : parsed;
  if (!object(table) || !Object.keys(table).length) {
    return { ok: false, error: "请填写至少一个连接器。可用 mcpServers 对象或直接按名称列出配置。" };
  }
  const rows: Connector[] = [];
  for (const [name, cfg] of Object.entries(table)) {
    const index = rows.length + 1;
    if (!name.trim() || !object(cfg) || !Object.keys(cfg).length) {
      return { ok: false, error: "第 " + index + " 项需要名称和非空的配置对象。" };
    }
    const { command, args, env, url } = cfg;
    const transport = cfg.type ?? cfg.transport ?? "stdio";
    if (typeof transport !== "string" || !transport.trim() ||
        (command != null && typeof command !== "string") ||
        (url != null && typeof url !== "string") ||
        (args != null && (!Array.isArray(args) || args.some(item => typeof item !== "string"))) ||
        (env != null && (!object(env) || Object.values(env).some(item => typeof item !== "string")))) {
      return { ok: false, error: "第 " + index + " 项的连接方式、参数或环境变量格式有误。" };
    }
    rows.push({
      name, transport, command: command || undefined, url: url || undefined, args: args ?? undefined,
      env: env == null ? undefined : env as Record<string, string>,
      is_active: false,
    });
  }
  return { ok: true, rows };
}
