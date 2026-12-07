// Running an app's device functions and device bindings from Workers over `DeviceLink` (`/relay/link`, `relay/link.ts`).
//
// Two kinds of functions touch a device's bindings:
// - Pure device functions (`onDevice === true`): placed on the device or using only `DEVICE_BINDINGS` + `FETCH`/`IMAGES`.
//   They run in QuickJS on the device via `runtime_op` with `what: "function.call"` and `code: app.ui`.
// - Mixed functions (`onDevice === false` but using device bindings alongside `BLOBS`/`ASSETS`/etc.): they run in `AppActor`
//   on Workers with `device` carried in `Whose`, and each `DEVICE_OPS` call (`files.*`, `chrome.*`, `shell.*`, ...) goes
//   over `DeviceLink` via `runtime_op` with binary frames for streaming bytes.
import { syncAccessStamp } from "../access.ts";
import { durable } from "../durable.ts";
import { cachedDevice, cachedDeviceBlob, cachedDevices, cachedOwners } from "../network.ts";
import { callDevice, type Answered, type PeerAddr } from "../relay/link.ts";
import type { Built } from "../deploy/deploy.ts";
import type { Tool } from "../mcp/shape.ts";
import type { Caller, Whose } from "./actor.ts";

/** The bindings only a device gives (`core/runtime/src/serve/mod.rs`'s `DEVICE_BINDINGS`). */
export const DEVICE_BINDINGS = ["INSPECTOR", "CHROME", "DESKTOP", "ACCESSIBILITY", "SHELL", "FILES", "MCP", "DEVICE"] as const;

/** The platform ops only a device answers (`core/runtime/src/serve/mod.rs`'s `DEVICE_OPS`). */
export const DEVICE_OPS = ["inspector.", "chrome.", "desktop.", "accessibility.", "shell.", "files.", "mcp.", "device."] as const;

const PORTABLE = ["FETCH", "IMAGES"] as const;

/** How long a device call waits before the device drops it (ms). */
const DEVICE_TIMEOUT_MS = 300_000;
/** Payloads up to this size buffer into a Uint8Array instead of returning a ReadableStream over WorkerEntrypoint RPC (avoids workerd#8674 false hang). */
const STREAM_ABOVE = 2_000_000;

/** Whether `tool` of `app` runs in QuickJS on a device (`Served::on_device`). */
export function onDevice(app: Built, tool: Tool): boolean {
  if (tool.placement === "device") return true;
  const uses = app.bindings[tool.export] ?? [];
  return (
    uses.some((b) => (DEVICE_BINDINGS as readonly string[]).includes(b)) &&
    uses.every((b) => (DEVICE_BINDINGS as readonly string[]).includes(b) || (PORTABLE as readonly string[]).includes(b))
  );
}

/** Whether platform op `what` is answered by a device binding. */
export const isDeviceOp = (what: string) => DEVICE_OPS.some((p) => what.startsWith(p));

const refused = (message: string) => new Error(JSON.stringify({ name: "RefusedError", message }));

/** The network's origin, as `WHO.device(origin, id)` expects it. */
export async function originOf(env: Env): Promise<string> {
  const address = env.ADDRESS ?? (await durable(env.PRESENCE, "network", (p) => p.networkAddress()).catch(() => null)) ?? "";
  try {
    return new URL(address).origin;
  } catch {
    return address;
  }
}

export type ListedDevice = {
  id: string;
  name: string | null;
  os: string;
  online: boolean;
  lastSeen: number | null;
  command: string | null;
  target: string | null;
  x_wing: string | null;
};

const normalizeOs = (os: string) => (["macos", "ios", "android", "linux", "windows"].includes(os) ? os : "web");

const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);

/**
 * `env.DEVICES.list(user?)`: the devices `whose` may reach (online only when `user` is omitted, matching
 * `Server::devices_list`), or with `user`, all of that person's devices (online and offline), which only they and the
 * network's owners (or housekeeping) may list.
 */
export async function devicesList(env: Env, whose: Whose, user?: string): Promise<ListedDevice[]> {
  if (!env.WHO?.devices) throw new Error("This network has no app that signs people in.");
  const owners = await cachedOwners(env);
  const isOwner = whose.actor !== null && owners.includes(whose.actor);
  if (user !== undefined) {
    if (whose.actor !== null && whose.actor !== user && !isOwner) {
      throw refused(`Only ${user} and the network's owners list ${user}'s devices.`);
    }
  }
  let kept: (Awaited<ReturnType<typeof cachedDevices>>[number] & { online: boolean; lastSeen: number | null })[];
  if (user !== undefined) {
    const all = await cachedDevices(env, user);
    const status = await durable(env.PRESENCE, "network", (p) => p.deviceStatus(all.map((d) => d.id))).catch(
      () => ({} as Record<string, { online: boolean; lastSeen: number | null }>),
    );
    kept = all.map((d) => ({ ...d, online: status[d.id]?.online ?? false, lastSeen: status[d.id]?.lastSeen ?? null }));
  } else {
    const [all, linkedIds] = await Promise.all([
      whose.subject === "network" && (isOwner || whose.actor === null)
        ? cachedDevices(env)
        : whose.subject
          ? cachedDevices(env, whose.subject)
          : Promise.resolve([]),
      durable(env.PRESENCE, "network", (p) => p.linkedIds()).catch(() => [] as string[]),
    ]);
    const linked = new Set(linkedIds);
    kept = all.filter((d) => linked.has(d.id)).map((d) => ({ ...d, online: true, lastSeen: null }));
  }

  return Promise.all(
    kept.map(async (d) => {
      const info = await cachedDeviceBlob(env, `${d.who}/devices/${d.id}`);
      const target = nonEmpty(info.target);
      const runs = target ? target.split("-")[0] : "";
      return {
        id: d.id,
        name: nonEmpty(info.name) ?? nonEmpty(d.name),
        os: normalizeOs(runs),
        online: d.online,
        lastSeen: d.lastSeen,
        command: nonEmpty(info.command) ?? nonEmpty(d.command),
        target,
        x_wing: nonEmpty(info.x_wing),
      };
    }),
  );
}

/** `env.DEVICES.owner(device)`: the person (`users/<name>`) a device belongs to, or null. */
export async function deviceOwner(env: Env, device: string): Promise<string | null> {
  if (!env.WHO?.device) return null;
  const origin = await originOf(env);
  return (await cachedDevice(env, origin, device))?.who ?? null;
}

/** Picks an online device for `whose` when no explicit device was given (`Server::device_for`). */
export async function pickOnlineDevice(env: Env, whose: Whose, name: string, args: unknown): Promise<string> {
  const online = await devicesList(env, whose);
  const has = (id: unknown): string | undefined => (typeof id === "string" && online.some((d) => d.id === id) ? id : undefined);
  const picked = has(whose.caller?.device) ?? has((args as Record<string, unknown> | null)?.device) ?? online[0]?.id;
  if (!picked) throw refused(`${name} runs on a device, and none of yours with the One App open is online.`);
  return picked;
}

/** Unwraps a `DeviceLink` JSON-RPC answer into `{ value, stream }`, throwing structured errors as `one.errorFrom` expects. */
export function unwrapDeviceAnswer(answered: Answered, isRuntimeOp: boolean): { value: unknown; stream?: ReadableStream<Uint8Array> } {
  const { response, bytes } = answered;
  if (response.error) throw refused(response.error.message || "the device refused");
  const result = response.result ?? {};
  const structured = result.structuredContent as Record<string, unknown> | null | undefined;
  if (result.isError === true) {
    if (structured && typeof structured === "object" && typeof structured.name === "string") {
      throw new Error(JSON.stringify(structured));
    }
    const text = Array.isArray(result.content) ? String((result.content[0] as { text?: unknown } | undefined)?.text ?? "") : "";
    if (text.startsWith("{")) {
      try {
        const parsed = JSON.parse(text) as { name?: unknown };
        if (typeof parsed?.name === "string") throw new Error(text);
      } catch (e) {
        if (e instanceof Error && e.message === text) throw e;
      }
    }
    throw refused(text || "the device refused");
  }
  if (structured && typeof structured === "object" && typeof structured.error === "string") {
    throw refused(structured.error);
  }
  if (isRuntimeOp) {
    return { value: structured && typeof structured === "object" && "value" in structured ? structured.value : null, stream: bytes };
  }
  if (structured !== undefined && structured !== null) return { value: structured, stream: bytes };
  const text = Array.isArray(result.content) ? String((result.content[0] as { text?: unknown } | undefined)?.text ?? "") : "";
  try {
    return { value: JSON.parse(text), stream: bytes };
  } catch {
    return { value: text, stream: bytes };
  }
}

/** Descriptor returned by `env.DEVICES.call(..., { direct: true })` so `front.ts` can hand off the call to iroh. */
export type DirectHandoffSpec =
  | {
      kind: "function";
      device: string;
      app: string;
      export: string;
      code: string;
      args: unknown;
      subject: string | null;
      caller: Caller;
    }
  | {
      kind: "tool";
      device: string;
      app: string;
      tool: string;
      args: unknown;
    };

/** Wire payload returned in `_meta["one/direct"]` telling a native client to invoke a peer device directly over iroh. */
export type DirectHandoff = {
  device: string;
  addr: PeerAddr;
  grant: unknown;
  request: { jsonrpc: "2.0"; id: number; method: "tools/call"; params: { name: string; arguments: unknown; _meta: Record<string, unknown> } };
  isRuntimeOp: boolean;
};

/**
 * Authorizes a direct device-to-device call, wakes the target's on-demand iroh endpoint via `DeviceLink`,
 * and returns an edge-signed peer grant plus the exact JSON-RPC request for the caller to send over iroh.
 * Returns `null` if the target is not peer-capable or R2 access stamp cannot be verified (caller falls back to `DeviceLink`).
 */
export async function prepareDirectCall(
  env: Env,
  whose: Whose,
  spec: DirectHandoffSpec,
  timeoutMs?: number,
): Promise<DirectHandoff | null> {
  if (!env.WHO?.peerGrant || !env.WHO?.attest) return null;
  const callerDevice = whose.caller?.device;
  if (!callerDevice) return null;
  const origin = await originOf(env);
  const target = await cachedDevice(env, origin, spec.device);
  if (!target) throw refused(`${spec.device} isn't a device of ${whose.actor ?? "this network"}'s.`);
  if (whose.actor !== null && target.who !== whose.actor) {
    const owner = whose.subject === "network" && (await cachedOwners(env)).includes(whose.actor);
    if (!owner) throw refused(`${spec.device} isn't a device of ${whose.actor}'s.`);
  }
  const stamp = await syncAccessStamp(env);
  if (stamp === null) return null;
  const addr = await durable(env.LINK, spec.device, (link) => link.peer(), { repeat: false }).catch(() => null);
  if (!addr) return null;
  // Ensure the relay URL always points to our edge DO.
  if (!addr.relay && origin) addr.relay = origin;
  const grant = await env.WHO.peerGrant(callerDevice, spec.device, target.who, stamp);
  const sameOwner = whose.actor !== null && target.who === whose.actor;
  const callerSigned = whose.caller?.client?.signed;
  const isRuntimeOp = spec.kind === "function";
  let signed: unknown;
  if (isRuntimeOp && sameOwner && callerSigned) {
    signed = callerSigned;
  } else {
    signed = await env.WHO.attest(
      target.who,
      spec.device,
      spec.kind === "tool" ? `${spec.app}_${spec.tool}` : "runtime_op",
      spec.kind === "tool"
        ? ((spec.args as Record<string, unknown>) ?? {})
        : { app: spec.app, what: "function.call", args: { export: spec.export, args: spec.args ?? {}, subject: spec.subject, caller: spec.caller ?? null, code: spec.code } },
    );
  }
  const meta: Record<string, unknown> = {
    "one/signed": signed,
    timeout: timeoutMs ?? DEVICE_TIMEOUT_MS,
  };
  const request =
    spec.kind === "tool"
      ? { jsonrpc: "2.0" as const, id: 1, method: "tools/call" as const, params: { name: spec.tool, arguments: spec.args ?? {}, _meta: meta } }
      : {
          jsonrpc: "2.0" as const,
          id: 1,
          method: "tools/call" as const,
          params: {
            name: "runtime_op",
            arguments: {
              args: {
                app: spec.app,
                what: "function.call",
                args: { export: spec.export, args: spec.args ?? {}, subject: spec.subject, caller: spec.caller ?? null, code: spec.code },
              },
            },
            _meta: meta,
          },
        };
  return { device: spec.device, addr, grant, request, isRuntimeOp };
}

/** Runs an app's pure-device function (`onDevice === true`) in QuickJS on `device` over `DeviceLink`. */
export async function callDeviceFunction(
  env: Env,
  app: Built,
  exportName: string,
  args: unknown,
  device: string,
  whose: Whose,
  signal?: AbortSignal,
): Promise<unknown> {
  const origin = await originOf(env);
  const answered = await callDevice(
    env,
    whose.actor,
    origin,
    device,
    {
      app: app.name,
      what: "function.call",
      args: { export: exportName, args: args ?? {}, subject: whose.subject, caller: whose.caller ?? null, code: app.ui },
      timeout: DEVICE_TIMEOUT_MS,
    },
    undefined,
    signal,
    { subject: whose.subject },
  );
  return unwrapDeviceAnswer(answered, true).value;
}

/** Runs a built-in device tool (`events_switch`, `load_now`, `ai-usage_read`, ...) on `device` over `DeviceLink`. */
export async function callDeviceTool(
  env: Env,
  tool: string,
  args: unknown,
  device: string,
  whose: Whose,
  signal?: AbortSignal,
): Promise<unknown> {
  const origin = await originOf(env);
  const answered = await callDevice(
    env,
    whose.actor,
    origin,
    device,
    { app: whose.app, what: "", tool, args: args ?? {}, timeout: DEVICE_TIMEOUT_MS },
    undefined,
    signal,
    { subject: whose.subject },
  );
  return unwrapDeviceAnswer(answered, false).value;
}

/** Runs a single device binding op (`files.*`, `chrome.*`, `shell.*`, ...) on `whose.device` (or a picked online device) over `DeviceLink`. */
export async function callDeviceOp(
  env: Env,
  what: string,
  args: unknown,
  body: Uint8Array | undefined,
  stream: ReadableStream<Uint8Array> | undefined,
  whose: Whose,
  signal?: AbortSignal,
): Promise<{ value: unknown; body?: Uint8Array; stream?: ReadableStream<Uint8Array> }> {
  const device = whose.device ?? (await pickOnlineDevice(env, whose, `${whose.app}'s ${what}`, args));
  const bytesIn =
    stream ??
    (body !== undefined
      ? new ReadableStream<Uint8Array>({
          start(c) {
            if (body.byteLength > 0) c.enqueue(body);
            c.close();
          },
        })
      : undefined);
  const origin = await originOf(env);
  const answered = await callDevice(
    env,
    whose.actor,
    origin,
    device,
    { app: whose.app, what, args: args ?? {}, timeout: DEVICE_TIMEOUT_MS },
    bytesIn,
    signal,
    { subject: whose.subject },
  );
  const unwrapped = unwrapDeviceAnswer(answered, true);
  if (unwrapped.stream) {
    const size = typeof (unwrapped.value as { bytes?: unknown } | null)?.bytes === "number" ? (unwrapped.value as { bytes: number }).bytes : 0;
    if (size <= STREAM_ABOVE) {
      return { value: unwrapped.value, body: new Uint8Array(await new Response(unwrapped.stream).arrayBuffer()) };
    }
  }
  return unwrapped;
}
