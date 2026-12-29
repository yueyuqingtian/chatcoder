/**
 * Native, passive collaboration account snapshot (not a provider-login service).
 * The backend owns permission checks; a readable snapshot never grants account actions.
 */
import type { AccountProvider } from "../../../client/src/components/collaboration/model";
import { getCapabilitiesPort } from "../ports/hostPort";

type SnapshotStatus = "ok" | "low" | "exhausted" | "unauthorized" | "error" | "unknown";
export type AccountSnapshotBucket = Readonly<{
  id: string;
  label: string;
  window: string;
  remainingPercent: number | null;
  resetAt: string | null;
  resetEpoch: number | null;
}>;

export type AccountSnapshotRow = Readonly<{
  id: number;
  provider: AccountProvider;
  label: string;
  plan: string;
  active: boolean;
  status: SnapshotStatus;
  lastSuccessAt: number | null;
  buckets: readonly AccountSnapshotBucket[];
  omittedBuckets: number;
}>;

export type AccountSnapshotResult =
  | { kind: "snapshot"; provider: AccountProvider; rows: readonly AccountSnapshotRow[] }
  | { kind: "denied"; status: 401 | 403 }
  | { kind: "unavailable"; status?: number }
  | { kind: "invalid-response" | "invalid-provider" | "cancelled" };

type SnapshotResponse = { ok: true; body: unknown } | { ok: false; status?: number };
type SnapshotGet = (path: string, signal?: AbortSignal) => Promise<SnapshotResponse>;

async function nativeSnapshot(path: string, signal?: AbortSignal): Promise<SnapshotResponse> {
  // The shared transport falls back to 12973 if its desktop IPC fails. Never use
  // it for account snapshots, or cross from a dying native profile to an old app.
  if (typeof window === "undefined" || window.top !== window ||
      window.location.protocol !== "chatcoder-ui:" || window.location.hostname !== "workspace") return {ok:false};
  const caps = getCapabilitiesPort();
  const getCap = caps.capabilityLoader, getPort = caps.backendPortLoader;
  if (!getCap || !getPort) return {ok:false};
  const capability = await getCap();
  if (signal?.aborted || capability?.isolated !== true) return {ok:false};
  const port = await getPort();
  if (!Number.isInteger(port) || port < 1 || port > 65535 || signal?.aborted) return {ok:false};
  const timeout = AbortSignal.timeout(8000);
  const response = await fetch("http://127.0.0.1:" + port + "/api" + path, {
    method:"GET", redirect:"error", cache:"no-store",
    signal:signal ? AbortSignal.any([signal,timeout]) : timeout,
  });
  if (!response.ok) return {ok:false,status:response.status};
  try { return {ok:true,body:await response.json()}; }
  catch { return {ok:true,body:null}; }
}
type Data = Record<string, unknown>;

const MAX_ACCOUNTS = 4096;
const MAX_BUCKETS = 256;
const STATUSES: ReadonlySet<unknown> = new Set(["ok","low","exhausted","unauthorized","error","unknown"]);
const providers: ReadonlySet<unknown> = new Set(["codex","antigravity"]);

const object = (x: unknown): x is Data => x !== null && typeof x === "object" && !Array.isArray(x);
const positiveId = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0;
const percent = (x: unknown): number | null => typeof x === "number" && x >= 0 && x <= 100 ? x : null;
const numberDate = (x: unknown): number | null => positiveId(x) ? x : null;
function text(x: unknown, max: number): string {
  return typeof x === "string" ? [...x.trim().slice(0, max * 2)].slice(0, max).join("") : "";
}

function bucket(x: unknown): AccountSnapshotBucket | null {
  if (!object(x) || typeof x.id !== "string" || x.id.length > 256 || !x.id.trim()) return null;
  return {
    id: x.id,
    label: text(x.label, 120),
    window: text(x.window, 40),
    remainingPercent: percent(x.remaining_pct),
    resetAt: text(x.reset_at, 40) || null,
    resetEpoch: numberDate(x.reset_epoch),
  };
}

function account(x: unknown, provider: AccountProvider): AccountSnapshotRow | null {
  if (!object(x) || x.provider !== provider || !positiveId(x.id)
      || typeof x.is_active !== "boolean" || !Array.isArray(x.buckets)) return null;
  const allowed = new Map<string, AccountSnapshotBucket>();
  for (const raw of x.buckets.slice(0, MAX_BUCKETS)) {
    const row = bucket(raw);
    if (row && !allowed.has(row.id)) allowed.set(row.id, row);
  }
  const label = text(x.label, 120);
  // Some legacy snapshots use the account address as the fallback label.
  // The passive handoff card doesn't need contact details or an external UID.
  const address = text(x.email, 320);
  return {
    id: x.id,
    provider,
    label: !label || (address && label.toLowerCase() === address.toLowerCase()) ? "#" + x.id : label,
    plan: text(x.plan_type, 80),
    active: x.is_active,
    status: STATUSES.has(x.status) ? x.status as SnapshotStatus : "unknown",
    lastSuccessAt: numberDate(x.quota_last_success_at),
    buckets: [...allowed.values()],
    omittedBuckets: x.buckets.length - allowed.size,
  };
}

/** A malformed or mixed-provider reply must not quietly become an empty or partial account list. */
function project(payload: unknown, provider: AccountProvider): readonly AccountSnapshotRow[] | null {
  if (!Array.isArray(payload) || payload.length > MAX_ACCOUNTS) return null;
  const result: AccountSnapshotRow[] = [];
  const identifiers = new Set<number>();
  for (const entry of payload) {
    const row = account(entry, provider);
    if (!row || identifiers.has(row.id)) return null;
    identifiers.add(row.id);
    result.push(row);
  }
  return result;
}

/** Fixed snapshot route only. There is deliberately no refresh, activation, or login method. */
export function createAccountSnapshotReader(fetchSnapshot: SnapshotGet = nativeSnapshot) {
  return async (provider: AccountProvider, signal?: AbortSignal): Promise<AccountSnapshotResult> => {
    if (signal?.aborted) return { kind: "cancelled" };
    if (!providers.has(provider)) return { kind: "invalid-provider" };
    try {
      const reply = await fetchSnapshot("/collaboration/accounts?snapshot=1&provider=" + provider, signal);
      if (signal?.aborted) return { kind: "cancelled" };
      if (!reply.ok) {
        const status = reply.status;
        return status === 401 || status === 403 ? { kind: "denied", status } : { kind: "unavailable", status };
      }
      const rows = project(reply.body, provider);
      return rows ? { kind: "snapshot", provider, rows } : { kind: "invalid-response" };
    } catch {
      return signal?.aborted ? { kind: "cancelled" } : { kind: "unavailable" };
    }
  };
}

export const readAccountSnapshot = createAccountSnapshotReader();
