/** 只读共享：同键并发复用，强制刷新替换旧代次；旧响应不得回填下一代缓存。 */
export function latestMemo<T>(ttl: number, limit: number, now: () => number = Date.now) {
  const saved = new Map<string, { time: number; value: T }>();
  const inflight = new Map<string, Promise<T>>();
  function peek(key: string) {
    const found = saved.get(key);
    if (!found) return;
    const age = now() - found.time;
    if (age >= 0 && age < ttl) return found.value;
    saved.delete(key);
  }
  function read(key: string, force: boolean, load: () => Promise<T>) {
    if (!force) {
      const hit = peek(key);
      if (hit !== undefined) return Promise.resolve(hit);
      const pending = inflight.get(key);
      if (pending) return pending;
    } else {
      saved.delete(key);
    }
    const request: Promise<T> = Promise.resolve().then(load).then(value => {
      if (inflight.get(key) === request) {
        if (saved.size >= limit) {
          const oldest = saved.keys().next().value;
          if (oldest !== undefined) saved.delete(oldest);
        }
        saved.set(key, { time: now(), value });
      }
      return value;
    }).finally(() => {
      if (inflight.get(key) === request) inflight.delete(key);
    });
    inflight.set(key, request);
    return request;
  }
  return { read, peek };
}
