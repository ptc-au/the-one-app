// A code mode script's side in its isolate (`src/codemode`): the few web globals OpenCode's interpreter and Effect use,
// and `__say`, which asks the host for a tool call. Nothing else reaches the world: no fetch, files or bindings.
// `execute` runs the interpreter's `run` once and says how it ended; the host hands each answer to a call to `reply`.
import { core } from "ext:core/mod.js";
import { op_codemode_done, op_codemode_log, op_codemode_say, op_codemode_sleep } from "ext:core/ops";

core.loadExtScript("ext:deno_webidl/00_webidl.js");
const encoding = core.loadExtScript("ext:deno_web/08_text_encoding.js");
const webCrypto = core.loadExtScript("ext:deno_crypto/00_crypto.js");

const timers = new Set();
let nextTimer = 1;
const setTimeout = (callback, ms = 0, ...args) => {
  const id = nextTimer++;
  timers.add(id);
  op_codemode_sleep(Math.max(0, Math.floor(ms))).then(() => {
    if (timers.delete(id)) callback(...args);
  });
  return id;
};
const clearTimeout = (id) => void timers.delete(id);

const log = (...parts) =>
  op_codemode_log(
    parts.map((part) => (typeof part === "string" ? part : part instanceof Error ? `${part}\n${part.stack}` : JSON.stringify(part) ?? String(part))).join(" "),
  );
const origin = Date.now();
const globals = {
  TextEncoder: encoding.TextEncoder,
  TextDecoder: encoding.TextDecoder,
  crypto: webCrypto.crypto,
  setTimeout,
  clearTimeout,
  setImmediate: (callback, ...args) => setTimeout(callback, 0, ...args),
  clearImmediate: clearTimeout,
  performance: { timeOrigin: origin, now: () => Date.now() - origin },
  console: { log, info: log, debug: log, warn: log, error: log },
  __say: op_codemode_say,
};
for (const [name, value] of Object.entries(globals)) {
  Object.defineProperty(globalThis, name, { value, writable: true, enumerable: false, configurable: true });
}

globalThis.execute = (script) =>
  globalThis.run(JSON.parse(script)).then(
    ({ ok, text }) => op_codemode_done(ok, text),
    (error) => op_codemode_done(false, `${error?.stack ?? error}`),
  );
