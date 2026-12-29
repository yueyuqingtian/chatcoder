/**
 * plan-fix24-8：消息流文件引用存在性探测与缓存（复用既有 /api/preview/stat）。
 * 不存在或为目录的引用保持为纯文本不可点击，彻底避免用户点击后撞见「未找到该文件」。
 */
import { previewApi, type PreviewSource } from "../../../client/src/api/client";

const HIT_TTL_MS = 60_000;
const MISS_TTL_MS = 20_000;
const MAX_CACHE = 512;
const MAX_CONCURRENCY = 6;

type CacheEntry = { exists: boolean; until: number };
const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<boolean>>();
const queue: Array<() => void> = [];
let active = 0;

function trimCache() {
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

function normalizeLocalFile(raw: string): string {
  const s = raw.trim();
  if (/^file:\/\//i.test(s)) {
    try {
      const u = new URL(s);
      let p = decodeURIComponent(u.pathname);
      if (/^\/[A-Za-z]:[\\/]/.test(p)) p = p.slice(1);
      return p.replace(/\\/g, "/");
    } catch {
      return s;
    }
  }
  return s.replace(/\\/g, "/");
}

function isAbsoluteLocal(path: string): boolean {
  return /^(?:[A-Za-z]:\/|\/)/.test(path) && !path.startsWith("//");
}

function buildSource(href: string, sessionId: number | null | undefined, projectId?: number | null): { key: string; source: PreviewSource } | null {
  if (typeof window === "undefined" || !sessionId || !Number.isSafeInteger(sessionId) || sessionId <= 0) return null;
  const normalized = normalizeLocalFile(href);
  if (!normalized || normalized.includes("\0") || normalized.includes("..")) return null;
  if (isAbsoluteLocal(normalized)) {
    const source: PreviewSource = { source: "local_ref", session_id: sessionId, path: normalized };
    return { key: `abs:${sessionId}:${normalized.toLowerCase()}`, source };
  }
  if (!projectId || projectId <= 0) return null;
  const rel = normalized.replace(/^\.\//, "");
  const source: PreviewSource = { source: "project", session_id: sessionId, project_id: projectId, path: rel };
  return { key: `proj:${projectId}:${sessionId}:${rel.toLowerCase()}`, source };
}

function runNext() {
  while (active < MAX_CONCURRENCY && queue.length) {
    const task = queue.shift()!;
    active++;
    task();
  }
}

export function cachedFileExists(href: string, sessionId: number | null | undefined, projectId?: number | null): boolean | undefined {
  const target = buildSource(href, sessionId, projectId);
  if (!target) return false;
  const entry = cache.get(target.key);
  if (!entry) return undefined;
  if (Date.now() > entry.until) {
    cache.delete(target.key);
    return undefined;
  }
  return entry.exists;
}

export function probeFileExists(href: string, sessionId: number | null | undefined, projectId?: number | null): Promise<boolean> {
  const target = buildSource(href, sessionId, projectId);
  if (!target) return Promise.resolve(false);
  const now = Date.now();
  const hit = cache.get(target.key);
  if (hit && now <= hit.until) return Promise.resolve(hit.exists);
  const running = inflight.get(target.key);
  if (running) return running;

  const task = new Promise<boolean>((resolve) => {
    const exec = async () => {
      let exists = false;
      try {
        const res = await previewApi.stat(target.source);
        exists = res?.exists === true && res?.is_dir !== true;
      } catch {
        exists = false;
      } finally {
        cache.delete(target.key);
        cache.set(target.key, { exists, until: Date.now() + (exists ? HIT_TTL_MS : MISS_TTL_MS) });
        trimCache();
        inflight.delete(target.key);
        active--;
        runNext();
        resolve(exists);
      }
    };
    queue.push(() => void exec());
    runNext();
  });

  inflight.set(target.key, task);
  return task;
}
