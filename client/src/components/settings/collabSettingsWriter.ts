/** plan-20261213-ultra-chrome：按修改顺序保存，扫描前必须等完路径写入。
 * 失败字段留到明确重试；同一字段若有更新，较早失败的值不得再次写回。 */
export function collabSettingsWriter<T extends object>(save: (patch: Partial<T>) => Promise<void>) {
  let chain = Promise.resolve();
  let failed: Partial<T> = {};
  let error = "";
  const send = (patch: Partial<T>, retry = false) => {
    chain = chain.then(async () => {
      const next = retry ? { ...failed, ...patch } : patch;
      const keys = Object.keys(next) as (keyof T)[];
      if (!keys.length) return;
      try {
        await save(next);
        for (const key of keys) delete failed[key];
        if (!Object.keys(failed).length) error = "";
      } catch (reason) {
        failed = { ...failed, ...next };
        error = (reason instanceof Error ? reason.message : String(reason)) || "请求失败";
      }
    });
    return chain.then(() => error);
  };
  // 离开面板后重新加载以服务端为准，旧失败值不可被另一次重试带回。
  function discardFailures() {
    failed = {};
    error = "";
  }
  return { send, settle: () => chain, discardFailures };
}
