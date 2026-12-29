/** Optional V41 session handshake. No REST, storage, routing, or user commands here. */
import type { ServerEvent } from "./ws.ts";

type Pair = { generation: string | null; seq: number; legacy: boolean };
type Emit = (frame: ServerEvent) => void;
const natural = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
const transient = (f: ServerEvent) => ["token.delta","thinking.delta","approval.explain.delta"].includes(f.event);
const unknownPair = (): Pair => ({ generation:null, seq:0, legacy:false });

/** One per explicit connect (project/session selection), never shared across owners. */
export class SessionCursor {
  private committed: Pair = unknownPair();
  private needsSnapshot = false;
  private attempt: object | null = null;
  private candidate: Pair | null = null;

  invalidate() {
    this.committed=unknownPair();
    this.candidate=null;
    this.needsSnapshot=true;
  }

  confirmSnapshot() {
    if (this.candidate && this.attempt) {
      this.needsSnapshot = false;
      this.committed = this.candidate;
      this.candidate = null;
    }
  }

  begin(emit: Emit, abort: () => void) {
    const owner = this.attempt = {};
    const sent = {...this.committed};
    let waiting = true;
    let batch: ServerEvent[] = [];
    this.candidate = null;
    const current = () => this.attempt === owner;
    const close = () => {
      if (!current()) return;
      clearTimeout(timer);
      this.attempt = this.candidate = null;
      batch = [];
    };
    const timeout = () => { if (current()) { close(); abort(); } };
    // An unacknowledged batch is never applied or counted. Bound slow/missing ACKs.
    const timer = setTimeout(timeout, 15000);
    return {
      payload: {last_seq:sent.seq, cursor_generation:sent.generation},
      close,
      receive: (f: ServerEvent) => {
        if (!current()) return;
        if (!waiting) {
          if (f.event === "sync.response") return; // unsolicited/duplicate ACK
          emit(f);
          if (!current()) return;
          const base = this.candidate ?? this.committed;
          if ((base.legacy || base.generation !== null) && natural(f.seq))
            base.seq = Math.max(base.seq,f.seq);
          return;
        }
        if (f.event !== "sync.response") {
          if (batch.length >= 2048) timeout();
          else batch.push(f);
          return;
        }
        waiting = false;
        clearTimeout(timer);
        const p = f.payload ?? {}, n = p.current_seq, k = p.count;
        const legacy = !Object.prototype.hasOwnProperty.call(p,"cursor_generation");
        const token = typeof p.cursor_generation === "string" && p.cursor_generation !== "" ? p.cursor_generation : null;
        const echo = p.last_seq === sent.seq;
        const shape = natural(n) && natural(k) && k <= batch.length && echo && typeof p.reset_required === "boolean";
        // Rust sends the k replay frames contiguously just before ACK, after any live prefix.
        const suffix = shape ? batch.slice(batch.length-k) : [];
        const continuous = shape && n >= sent.seq && k === n-sent.seq
          && suffix.every((frame,i) => frame.seq === sent.seq+i+1);
        const reset = this.needsSnapshot || (legacy
          ? p.reset_required === true || sent.generation !== null || !shape
          : p.reset_required !== false || !token || token !== sent.generation || !continuous);
        const reliable = shape && (legacy || (token && (p.reset_required === true ? k === 0 : token === sent.generation && continuous)));
        const next: Pair = !reliable || !natural(n) ? unknownPair() :
          {generation:token,seq:n,legacy};
        if (reset) {
          // Discard the old generation now, not when REST returns. A dropped/failed
          // snapshot cannot authorize this candidate on a subsequent connection.
          this.needsSnapshot = true;
          this.committed = unknownPair();
          this.candidate = next;
        }
        const frames = batch;
        batch = [];
        if (reset) {
          emit({...f,payload:{...p,reset_required:true}});
          // V41 guarantees zero replay in a well-formed reset; this prefix is live.
          // A contradictory/malformed handshake never releases durable buffered frames.
          const liveOnly = !legacy && shape && p.reset_required === true && k === 0;
          for (const frame of frames) if (current() && (liveOnly || transient(frame))) emit(frame);
        } else {
          if (legacy) {
            for (const frame of frames) {
              if (!current()) return;
              emit(transient(frame) ? frame : {...frame,replay:true});
            }
          } else {
            // The receiver subscribes before the request. Live events also in the replay
            // suffix must retain their live semantics (notably tool.output and thread frames).
            const live = frames.slice(0,frames.length-suffix.length);
            let replayIndex=0;
            const replayBefore = (seq: number) => {
              while (current() && replayIndex<suffix.length && suffix[replayIndex].seq! < seq)
                emit({...suffix[replayIndex++],replay:true});
            };
            const first=live.find(frame=>natural(frame.seq)&&frame.seq>sent.seq);
            replayBefore(first?.seq ?? Number.POSITIVE_INFINITY);
            for (const frame of live) {
              if (!current()) return;
              if (natural(frame.seq) && frame.seq>0) {
                if (frame.seq<=sent.seq) continue;
                replayBefore(frame.seq);
                if (suffix[replayIndex]?.seq===frame.seq) replayIndex++;
              }
              if (current()) emit(frame);
            }
            replayBefore(Number.POSITIVE_INFINITY);
          }
          if (current()) this.committed = next;
          if (current()) emit(f);
        }
      },
    };
  }
}
