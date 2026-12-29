/** plan-20261214-account-single-refresh：单账号独立刷新前端 store 并发控制与卡片按钮渲染测试。 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";
import * as roomEditReceipt from "../src/components/collaboration/roomEditReceipt";
import * as roomSync from "../../frontend/src/core/roomDirectorySync";
import * as inputResources from "../src/components/collaboration/inputResources";
import * as model from "../src/components/collaboration/model";
import type { CollabAccount } from "../src/components/collaboration/model";

const require = createRequire(import.meta.url);

function transpile<T>(relPath: string, resolveDep: (id: string) => unknown): T {
  const source = readFileSync(new URL(relPath, import.meta.url), "utf8");
  const compiled = ts
    .transpileModule(source, {
      fileName: relPath,
      compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 },
    })
    .outputText.replace(/\bimport\.meta\b/g, "({})");
  const mod = { exports: {} as T };
  new Function("require", "module", "exports", compiled)(
    (id: string) => {
      if (id === "react" || id === "react/jsx-runtime" || id === "zustand") return require(id);
      return resolveDep(id);
    },
    mod,
    mod.exports,
  );
  return mod.exports;
}

// 1) 验证 store.ts 中 refreshAccount 的单账号更新、并发去重、失败清理与双向防乱序覆盖
const storage = new Map<string, string>();
(globalThis as Record<string, unknown>).localStorage = {
  getItem: (k: string) => storage.get(k) ?? null,
  setItem: (k: string, v: string) => void storage.set(k, v),
};

const makeAccount = (id: number, provider: "codex" | "antigravity", pct: number, active = false): CollabAccount => ({
  id,
  provider,
  account_uid: `${provider}:user${id}@example.com`,
  label: `user${id}@example.com`,
  email: `user${id}@example.com`,
  plan_type: provider === "codex" ? "team" : "google_oauth",
  is_active: active,
  status: pct <= 15 ? "low" : "ok",
  min_remaining_pct: pct,
  ordinary_allowed: pct > 0,
  buckets: [
    {
      id: `${provider}:5h`,
      group: provider,
      label: "5 小时窗口",
      window: "5h",
      remaining_pct: pct,
      used_pct: 100 - pct,
      reset_at: "",
    },
  ],
  error: "",
});

type Deferred<T> = { promise: Promise<T>; resolve: (value: T) => void; reject: (err: unknown) => void };
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let getAccountsMock: (url: string) => Promise<CollabAccount[]> = async () => [];
let postMock: (url: string, body: unknown) => Promise<unknown> = async () => ({});

const storeMod = transpile<{
  useBot: {
    getState: () => {
      accounts: CollabAccount[];
      accountsLoading: boolean;
      refreshingAccountIds: number[];
      loadAccounts: (refresh?: boolean) => Promise<CollabAccount[]>;
      refreshAccount: (accountId: number) => Promise<CollabAccount>;
    };
    setState: (partial: Record<string, unknown>) => void;
  };
  botApi: { refreshAccount: (id: number) => Promise<CollabAccount> };
}>("../src/components/collaboration/store.ts", (id) => {
  if (id === "../../api/client") {
    return {
      api: { getGlobalSettings: async () => ({}) },
      collaborationHttp: {
        get: (url: string) => getAccountsMock(url),
        post: (url: string, body: unknown) => postMock(url, body),
        patch: async () => ({}),
        del: async () => true,
        postCancel: async () => ({}),
      },
    };
  }
  if (id === "./model") return model;
  if (id === "./inputResources") return inputResources;
  if (id === "./roomEditReceipt") return roomEditReceipt;
  if (id === "../../../../frontend/src/core/roomDirectorySync") return roomSync;
  throw new Error(`未隔离的 store 依赖：${id}`);
});

const initialList = [
  makeAccount(1, "codex", 87, true),
  makeAccount(2, "codex", 40, false),
  makeAccount(3, "antigravity", 95, true),
];
storeMod.useBot.setState({ accounts: initialList });

const postCalls: string[] = [];
const d1 = deferred<CollabAccount>();
postMock = (url) => {
  postCalls.push(url);
  return d1.promise;
};

// 对同一账号并发发起两次 refreshAccount，应去重共用同一个请求并正确维护 refreshingAccountIds
const p1 = storeMod.useBot.getState().refreshAccount(2);
const p2 = storeMod.useBot.getState().refreshAccount(2);
assert.equal(p1, p2);
assert.deepEqual(storeMod.useBot.getState().refreshingAccountIds, [2]);
assert.deepEqual(postCalls, ["/collaboration/accounts/2/refresh"]);

d1.resolve(makeAccount(2, "codex", 99, false));
const updated2 = await p1;
assert.equal(updated2.min_remaining_pct, 99);
assert.deepEqual(storeMod.useBot.getState().refreshingAccountIds, []);
assert.deepEqual(
  storeMod.useBot.getState().accounts.map((a) => [a.id, a.min_remaining_pct]),
  [[1, 87], [2, 99], [3, 95]],
);

// 失败路径：reject 后必须清理 refreshingAccountIds 与在途去重表，并允许后续重试
const failedReq = deferred<CollabAccount>();
postMock = () => failedReq.promise;
const retryAttempt1 = storeMod.useBot.getState().refreshAccount(2);
assert.deepEqual(storeMod.useBot.getState().refreshingAccountIds, [2]);
failedReq.reject(new Error("网络超时"));
await assert.rejects(retryAttempt1, /网络超时/);
assert.deepEqual(storeMod.useBot.getState().refreshingAccountIds, []);

postMock = async () => makeAccount(2, "codex", 71, false);
const retryAttempt2 = await storeMod.useBot.getState().refreshAccount(2);
assert.equal(retryAttempt2.min_remaining_pct, 71);

// 单卡刷新不允许把其他账号的响应写入其卡片。
postMock = async () => makeAccount(1, "codex", 1, true);
await assert.rejects(storeMod.useBot.getState().refreshAccount(2), /未收到该账号/);
assert.equal(storeMod.useBot.getState().accounts[0].min_remaining_pct, 87);
assert.deepEqual(storeMod.useBot.getState().refreshingAccountIds, []);

// 乱序竞态保护 A：慢 loadAccounts(false) 迟到返回时，不得把更新的单账号刷新结果覆盖回旧值
const slowBatch = deferred<CollabAccount[]>();
getAccountsMock = () => slowBatch.promise;
const batchPromise = storeMod.useBot.getState().loadAccounts(false);

const newerSingle = deferred<CollabAccount>();
postMock = () => newerSingle.promise;
const singlePromise = storeMod.useBot.getState().refreshAccount(2);
newerSingle.resolve(makeAccount(2, "codex", 66, false));
await singlePromise;

slowBatch.resolve([
  makeAccount(1, "codex", 80, true),
  makeAccount(2, "codex", 10, false),
  makeAccount(3, "antigravity", 92, true),
]);
await batchPromise;
assert.deepEqual(
  storeMod.useBot.getState().accounts.map((a) => [a.id, a.min_remaining_pct]),
  [[1, 80], [2, 66], [3, 92]],
);

// 乱序竞态保护 B：先发起但慢返回的 refreshAccount(2)，不得覆盖后发起却先返回的 loadAccounts(true)
const slowSingle = deferred<CollabAccount>();
postMock = () => slowSingle.promise;
const slowSinglePromise = storeMod.useBot.getState().refreshAccount(2);

const fastForced = deferred<CollabAccount[]>();
getAccountsMock = () => fastForced.promise;
const fastForcedPromise = storeMod.useBot.getState().loadAccounts(true);
fastForced.resolve([
  makeAccount(1, "codex", 81, true),
  makeAccount(2, "codex", 77, false),
  makeAccount(3, "antigravity", 94, true),
]);
await fastForcedPromise;

slowSingle.resolve(makeAccount(2, "codex", 11, false));
const returnedSlow = await slowSinglePromise;
assert.equal(returnedSlow.min_remaining_pct, 77);
assert.deepEqual(
  storeMod.useBot.getState().accounts.map((a) => [a.id, a.min_remaining_pct]),
  [[1, 81], [2, 77], [3, 94]],
);

// 乱序竞态保护 C：loadAccounts(true) 探活期间触发的缓存 loadAccounts(false)，不得吞掉或覆盖 loadAccounts(true)
const slowForcedLoad = deferred<CollabAccount[]>();
const fastCachedLoad = deferred<CollabAccount[]>();
const readModes: string[] = [];
getAccountsMock = (url) => {
  readModes.push(url);
  return url.endsWith("?refresh=1") ? slowForcedLoad.promise : fastCachedLoad.promise;
};
const forcedP = storeMod.useBot.getState().loadAccounts(true);
const cachedP = storeMod.useBot.getState().loadAccounts(false);
fastCachedLoad.resolve([
  makeAccount(1, "codex", 15, true),
  makeAccount(2, "codex", 15, false),
  makeAccount(3, "antigravity", 15, true),
]);
await cachedP;
assert.equal(storeMod.useBot.getState().accountsLoading, true);
assert.deepEqual(
  storeMod.useBot.getState().accounts.map((a) => [a.id, a.min_remaining_pct]),
  [[1, 81], [2, 77], [3, 94]],
);
slowForcedLoad.resolve([
  makeAccount(1, "codex", 88, true),
  makeAccount(2, "codex", 89, false),
  makeAccount(3, "antigravity", 96, true),
]);
await forcedP;
assert.equal(storeMod.useBot.getState().accountsLoading, false);
assert.deepEqual(
  storeMod.useBot.getState().accounts.map((a) => [a.id, a.min_remaining_pct]),
  [[1, 88], [2, 89], [3, 96]],
);

assert.deepEqual(readModes, ["/collaboration/accounts?refresh=1", "/collaboration/accounts?snapshot=1"]);

// 后发的空快照仍有权威性，旧快照不得恢复已经移除的账号。
const lateSnapshot = deferred<CollabAccount[]>();
getAccountsMock = () => lateSnapshot.promise;
const oldSnapshot = storeMod.useBot.getState().loadAccounts(false);
getAccountsMock = async () => [];
await storeMod.useBot.getState().loadAccounts(false);
lateSnapshot.resolve(initialList);
await oldSnapshot;
assert.deepEqual(storeMod.useBot.getState().accounts, []);
storeMod.useBot.setState({ accounts: initialList });

// 2) 验证 AccountQuotaPanel 渲染每张卡片独立的刷新按钮、单卡加载态与操作互斥禁用
const { Button } = transpile<{ Button: unknown }>("../src/components/ui/Button.tsx", (id) => {
  throw new Error(`未隔离的 Button 依赖：${id}`);
});
const passthroughBox = ({ children, title, actions }: { children?: ReactNode; title?: ReactNode; actions?: ReactNode }) =>
  createElement("div", null, title, actions, children);
const emptyView = () => null;
const panelDeps = (stateOverride: { accounts: CollabAccount[]; accountsLoading: boolean; refreshingAccountIds: number[] }) => {
  const deps: Record<string, unknown> = {
    "../../store/toast": { notify: { success: () => {}, error: () => {} } },
    "../ui": {
      Badge: ({ children }: { children?: ReactNode }) => createElement("span", null, children),
      Button,
      Dialog: emptyView,
      Input: emptyView,
      Section: passthroughBox,
      Segmented: emptyView,
      Switch: emptyView,
      Tooltip: ({ content, children }: { content: string; children?: ReactNode }) =>
        createElement("span", { "data-tooltip": content }, children),
    },
    "./Common": {
      Avatar: emptyView,
      icon: (glyph: string) => createElement("span", { "data-icon": glyph }),
    },
    "./model": model,
    "./store": {
      botApi: storeMod.botApi,
      useBot: (selector: (s: unknown) => unknown) =>
        selector({
          ...stateOverride,
          loadAccounts: async () => stateOverride.accounts,
          refreshAccount: async (id: number) => makeAccount(id, "codex", 100),
        }),
    },
  };
  return deps;
};

const quotaPanelDeps = panelDeps({ accounts: initialList, accountsLoading: false, refreshingAccountIds: [2] });
const quotaMod = transpile<{
  AccountQuotaPanel: () => ReactNode;
  AccountRefreshButton: (props: Record<string, unknown>) => ReactElement;
  AddAccountDialog: () => ReactNode;
  QuotaBuckets: () => ReactNode;
  quotaTone: (pct: number | null | undefined) => string;
}>(
  "../src/components/collaboration/AccountQuotaPanel.tsx",
  (id) => quotaPanelDeps[id],
);

const html = renderToStaticMarkup(createElement(quotaMod.AccountQuotaPanel));
assert.ok(html.includes("已保存的快照，并非实时数据"));
assert.ok(html.includes('aria-label="刷新 user1@example.com 额度"'));
assert.ok(html.includes('aria-label="刷新 user2@example.com 额度"'));
assert.ok(html.includes('aria-label="刷新 user3@example.com 额度"'));
assert.ok(html.includes('data-tooltip="刷新此账号额度"'));
// 仅账号 2 的刷新按钮处于 loading 占位态（含 .btn-spinner 与 aria-busy），且同卡切换/刷新/重命名/移除均遵循互斥
assert.match(
  html,
  /<button[^>]*is-loading[^>]*aria-busy="true"[^>]*aria-label="刷新 user2@example\.com 额度"/,
);
assert.doesNotMatch(
  html,
  /<button[^>]*is-loading[^>]*aria-label="刷新 user1@example\.com 额度"/,
);
assert.match(
  html,
  /<button[^>]*disabled=""[^>]*>切换使用<\/button>[\s\S]*?<button[^>]*aria-label="刷新 user2@example\.com 额度"[\s\S]*?<button[^>]*disabled=""[^>]*aria-label="重命名备注"[\s\S]*?<button[^>]*disabled=""[^>]*aria-label="移除账号"/,
);

// 3) 验证 AccountSwitchResumeDialog 复用 AccountRefreshButton 且阻止事件冒泡到外层 radio
const { AccountSwitchResumeDialog } = transpile<{
  AccountSwitchResumeDialog: (props: Record<string, unknown>) => ReactNode;
}>("../src/components/collaboration/AccountSwitchResumeDialog.tsx", (id) => {
  if (id === "./AccountQuotaPanel") {
    return {
      AccountRefreshButton: quotaMod.AccountRefreshButton,
      AddAccountDialog: emptyView,
      QuotaBuckets: emptyView,
      quotaTone: quotaMod.quotaTone,
    };
  }
  if (id === "../ui") {
    return {
      ...quotaPanelDeps["../ui"] as object,
      Dialog: ({ children, footer }: { children?: ReactNode; footer?: ReactNode }) =>
        createElement("div", null, children, footer),
      Textarea: emptyView,
    };
  }
  return quotaPanelDeps[id];
});

const dialogHtml = renderToStaticMarkup(
  createElement(AccountSwitchResumeDialog, {
    open: true,
    room: { id: 1, title: "测试", project: 1, members: [], updated: 1, running: false, waiting: false, archived: false },
    agent: "codex",
    onClose: () => {},
  }),
);
assert.ok(dialogHtml.includes("已保存的快照，并非实时数据"));
assert.ok(dialogHtml.includes('aria-label="刷新 user1@example.com 额度"'));
assert.ok(dialogHtml.includes('aria-label="刷新 user2@example.com 额度"'));
assert.match(
  dialogHtml,
  /<button[^>]*is-loading[^>]*aria-busy="true"[^>]*aria-label="刷新 user2@example\.com 额度"/,
);

// 直接验证 AccountRefreshButton 在 stopPropagation=true 时会调用 stopPropagation 避免触发外层 radio 选中
const useStateHook = {
  state: [0, () => {}],
};
void useStateHook;
const renderedBtn = quotaMod.AccountRefreshButton({
  account: initialList[0],
  stopPropagation: true,
});
// 从 Tooltip -> Button 提取 onClick 并验证冒泡拦截
const buttonEl = renderedBtn.props.children as ReactElement<{ onClick: (e: { stopPropagation: () => void }) => void }>;
let stopped = false;
buttonEl.props.onClick({
  stopPropagation: () => {
    stopped = true;
  },
});
assert.equal(stopped, true);

console.log("协作账号单账号刷新 store 并发控制与 UI 渲染测试通过");
