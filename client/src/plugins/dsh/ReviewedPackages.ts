import type { ComponentType } from "react";
import type { Registration } from "../../../../frontend/src/installed/reviewedPages";

export type Settings = { close(): void };
export type Config = { view: "page" | "summary" };
export type Client = ComponentType<Settings> | ComponentType<Config>;

/**
 * 发布时逐项静态链接已审阅的 UI 模块，并在 bundles 指定确切包、版本与行。
 * 不能用安装清单、窗口参数、插件导出路径或本地存储填充此表。
 * 当前发行版没有获审外部客户端。测试样例仅进入独立离线夹具。
 */
export const reviewedPackages: readonly Registration<Client>[] = Object.freeze([]);
