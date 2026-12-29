"use strict";

// plan-ownedpause-01 只从原宿主确认过的私有上下文取对象，禁止按外部标识重新寻址。
const HOME = "chatcoder-owned-debug://runtime/index.html";
const SCRIPT = "chatcoder-owned-debug://runtime/runtime.js";
const keys = ["profile", "actor", "project", "session", "generation"];
const exact = (value, names) => value && Object.keys(value).length === names.length &&
  names.every(k => Object.hasOwn(value, k));

function bindPause(ctx, current, authority) {
  const {wc, owner, viewEpoch, handle} = ctx;
  const scope = Object.freeze({...ctx.scope});
  const debug = wc.debugger;
  let script, frame, disposed = false, busy = false;
  const same = s => exact(s, keys) && keys.every(k => scope[k] === s[k]);
  function dispose() {
    if (disposed) return;
    disposed = true;
    script = frame = undefined;
    debug.off("message", observe);
    for (const [source, name] of exits) source.off(name, dispose);
  }
  const exits = [[debug,"detach"], [owner,"closed"], [wc,"destroyed"],
    [wc,"render-process-gone"], [wc,"did-start-navigation"]];
  function observe(_, event, data) {
    if (event === "Debugger.scriptParsed" && data?.url === SCRIPT) {
      if (script) return dispose();
      script = data.scriptId;
    }
    if (event === "Debugger.resumed" || event === "Debugger.globalObjectCleared") frame = undefined;
    if (event !== "Debugger.paused") return;
    frame = undefined;
    const top = data?.callFrames?.[0];
    if (!script || top?.location?.scriptId !== script || top.functionName !== "sample" ||
        ![3,4].includes(top.location.lineNumber)) return;
    const scopes = top.scopeChain?.filter(s => s.type === "script");
    const objectId = scopes?.[0]?.object?.objectId;
    if (scopes?.length === 1 && typeof objectId === "string" && objectId.length)
      frame = {objectId, line:top.location.lineNumber + 1, pause:ctx.pauseSeq};
  }
  debug.on("message", observe);
  for (const [source, name] of exits) source.once(name, dispose);

  async function read(raw) {
    const hit = frame;
    if (busy || !hit || !exact(raw, ["op","id","scope","viewEpoch","handle"]) ||
        raw.op !== "status" || !Number.isSafeInteger(raw.id) || raw.id <= 0 ||
        raw.handle !== handle || raw.viewEpoch !== viewEpoch || !same(raw.scope)) return;
    const id = raw.id;
    const live = () => !disposed && frame === hit && ctx.pauseSeq === hit.pause &&
      ctx.paused && ctx.offered && !ctx.revoked && ctx.wc === wc && ctx.owner === owner &&
      ctx.handle === handle && ctx.viewEpoch === viewEpoch && same(ctx.scope) &&
      current(ctx) && wc.getURL() === HOME;
    busy = true;
    let timer;
    try {
      if (!live() || !await authority(scope, owner, viewEpoch) || !live()) return;
      // plan-ownedpause-01 只读脚本词法作用域自身的数据描述符，绝不请求求值或调用访问器。
      const props = await Promise.race([
        debug.sendCommand("Runtime.getProperties", {objectId:hit.objectId, ownProperties:true}),
        new Promise(resolve => { timer = setTimeout(resolve, 900); })
      ]);
      if (!props) return dispose();
      if (props.exceptionDetails || !live()) return;
      const rows = props.result.filter(p => p.name === "sequence");
      const row = rows[0], sequence = row?.value?.value;
      if (rows.length !== 1 || row.get || row.set || row.wasThrown || row.isOwn !== true ||
          row.value?.type !== "number" || !Number.isSafeInteger(sequence) || sequence < 0) return;
      if (!await authority(scope, owner, viewEpoch) || !live()) return;
      return {id, viewEpoch, pause:hit.pause, line:hit.line, sequence};
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
      busy = false;
    }
  }
  return {read, dispose};
}
module.exports = {bindPause};
