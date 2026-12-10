// A device's link to the edge: the WebSocket each of a network's devices holds at `/relay/link` while its program runs, down
// which anything of the edge's (a Worker running an app's function) calls a binding only a device has (`SHELL`, `FILES`,
// `CHROME`, `DESKTOP`, ...), as a server does over the relay (`runtime_op`, `core/runtime/src/serve/device.rs`). One
// `DeviceLink` per device, a Durable Object, whose WebSockets hibernate while nothing is called.
//
// What crosses it is `core/client/src/link.rs`'s: a call is a text frame, `{id, request, bytes?}`, `request` being
// the JSON-RPC `tools/call` of `runtime_op` that the device answers whoever asks it (`Client::answer`), whose signed
// grant (`_meta["one/signed"]`) the device checks as it does a server's, and its answer is a text frame,
// `{id, response, bytes?}`. Where `bytes` is true, binary frames follow, each `<id: u32 big-endian><bytes>`, and an
// empty one (just the id) ends them. The bytes are the call's `body` (`args.body` going, `structuredContent.body`
// answered), which a device's tools take and give as base64 JSON, so none of the edge's memory, nor the frames, hold
// it so. `{id, cancel: true}` from here has the device drop a call. `{notification}` is a JSON-RPC notification the edge says
// unasked (`notify`, `notices.ts`). Each call's frames are `calls.ts`'s.
import { DurableObject } from "cloudflare:workers";
import { pushAgentFilesToDevice } from "../agent-files.ts";
import { failing } from "../ask.ts";
import { durable, transient } from "../durable.ts";
import { cachedDevice, cachedOwners, signedMembers } from "../network.ts";
import { step, type Calls, type Do, type Event } from "./calls.ts";
import { send } from "./common.ts";

/** How many bytes of a call's body one frame holds at most: a WebSocket message the edge takes is at most 32 MiB, as Workers says, and a smaller one lets calls share the socket. */
export const FRAME = 1024 * 1024;

/** How often a device's client pings down its link, and how many quiet intervals either side takes a link for gone: `PING` and
 * `QUIET` in `core/client/src/link.rs`, which the client holds the edge to. The auto-response below answers the ping without
 * waking this object, and keeps when it last did, so a call can tell a device that stopped pinging from one that's slow. */
const PING = 15_000;
const QUIET = 2;

/** What a Worker asks a device: either a binding call `what` of `app` (`shell.run`, or `function.call` for a placed
 * function), or a built-in device `tool` (`events_switch`), with `args`, and the `signed` grant the call is made on
 * (`attest` in `core/edge/sign-in/signed.ts`), which the device checks (omitted for housekeeping, which checks grants).
 * `timeout` is how long its caller waits, in ms, which the device holds the call to (`_meta.timeout`). `id` is the
 * caller's own, which cancels it. */
export type Asked = { id: string; app: string; what: string; tool?: string; args?: unknown; signed?: unknown; timeout?: number };

/** What the device answered: its JSON-RPC response, and its bytes, if it gave any. */
export type Answered = { response: { result?: { isError?: boolean; structuredContent?: unknown; content?: unknown }; error?: { message?: string } }; bytes?: ReadableStream<Uint8Array> };

/** A socket's calls, as `calls.ts` has them, and what each one's caller and bytes are waiting on. */
type Session = {
  calls: Calls;
  open: Map<number, { caller: string; answer: (answered: Answered) => void; fail: (error: Error) => void; bytes?: WritableStreamDefaultWriter<Uint8Array> }>;
};

type Attached = { device: string; run: string; until: number; at: number; peer?: boolean };

const frame = (id: number, bytes: Uint8Array) => {
  const out = new Uint8Array(4 + bytes.length);
  new DataView(out.buffer).setUint32(0, id);
  out.set(bytes, 4);
  return out;
};

/** In Telemetry as a span of its own, as `Relay` says who connects. */
const say = (name: string, attributes: Record<string, string | number | boolean>) => console.log(JSON.stringify({ telemetry: { name, start: Date.now(), end: Date.now(), attributes } }));

/** What a call fails with when the device's connection to the edge did, whether its socket went or the object holding them did. */
const ENDED = "This device's connection to the network's edge ended before it answered.";

export class DeviceLink extends DurableObject<Env> {
  /** The id the next call gets: up from 1, so no call on a socket is taken for another's. */
  #next = 1;
  #sessions = new Map<WebSocket, Session>();
  /** The call each caller's id is, while it's open. */
  #ids = new Map<string, { id: number; socket: WebSocket }>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    // A client pings down its link as iroh's do (`link.rs`), to know a socket that went quiet without closing is gone: the runtime answers, without waking this.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  /** The run of a client on this device opens its WebSocket here (`relay.ts`'s `/relay/link`), good until its token ends. */
  async fetch(request: globalThis.Request) {
    const [client, server] = Object.values(new WebSocketPair());
    const attached: Attached = {
      device: request.headers.get("one-device") ?? request.headers.get("one-key")!,
      run: request.headers.get("one-key")!,
      until: Number(request.headers.get("one-until")),
      at: Date.now(),
      peer: request.headers.get("one-peer") === "1",
    };
    this.ctx.acceptWebSocket(server, [attached.run]);
    server.serializeAttachment(attached);
    const stamp = request.headers.get("one-stamp");
    if (attached.peer) {
      const members = await signedMembers(this.env, attached.device, stamp ?? undefined).catch(() => null);
      if (stamp !== null || members !== null) {
        send(
          server,
          JSON.stringify({
            ...(stamp !== null && { access: { stamp, revoked: [] } }),
            ...(members !== null && { members }),
          }),
        );
      }
    }
    say("edge link opened", { "one.device": attached.device, "one.run": attached.run, "link.until": attached.until, "link.sockets": this.ctx.getWebSockets().length });
    this.ctx.waitUntil(durable(this.env.PRESENCE, "network", (presence) => presence.linked(attached.device, true)).catch(() => {}));
    this.ctx.waitUntil(pushAgentFilesToDevice(this.env, attached.device, (asked) => this.call(asked)).catch(() => {}));
    return new Response(null, { status: 101, webSocket: client });
  }

  /** The newest of the device's runs' sockets that's open and whose token hasn't ended. */
  #socket(): WebSocket | undefined {
    const now = Date.now();
    return this.ctx
      .getWebSockets()
      .filter((socket) => socket.readyState === WebSocket.OPEN && (socket.deserializeAttachment() as Attached).until > now)
      .sort((a, b) => (b.deserializeAttachment() as Attached).at - (a.deserializeAttachment() as Attached).at)[0];
  }

  /**
   * Tells the device's connected clients something unasked: `message` is a JSON-RPC notification (`{notification}` frame,
   * `core/client/src/link.rs`), which they treat as a server's, as `notifications/one/changed` has their views read again.
   */
  notify(message: string): void {
    const now = Date.now();
    for (const socket of this.ctx.getWebSockets()) {
      if ((socket.deserializeAttachment() as Attached).until > now) send(socket, message);
    }
  }

  /** Whether a run of the device's client is connected, as a call would find it. */
  connected() {
    return this.#socket() !== undefined;
  }

  /**
   * Ends the calls still open on a socket whose device stopped pinging as gone peers, as `webSocketClose` would: a device
   * that sleeps or loses its network leaves a socket the platform keeps open for minutes, and a call down it would wait
   * for all of them. Its client pings every `PING`, so a socket quiet for `QUIET` of them is a device that's gone.
   */
  async alarm() {
    const now = Date.now();
    let next = Infinity;
    for (const socket of this.ctx.getWebSockets()) {
      if (!this.#sessions.get(socket)?.open.size) continue;
      const at = this.#deadline(socket);
      if (at <= now) this.#gone(socket);
      else next = Math.min(next, at);
    }
    if (next === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  /** When the device's last ping, plus the quiet it's given, takes the socket for gone. A socket that has never pinged
   *  (a client built before `link.rs` did) has no deadline: the link has nothing to tell it from one that's alive. */
  #deadline(socket: WebSocket): number {
    const heard = this.ctx.getWebSocketAutoResponseTimestamp(socket);
    return heard === null ? Infinity : heard.getTime() + PING * QUIET;
  }

  /** Ends what a quiet socket's calls wait for as a gone peer, and says the device isn't connected. */
  #gone(socket: WebSocket) {
    const attached = socket.deserializeAttachment() as Attached | null;
    say("edge link quiet", { "one.device": attached?.device ?? "", "link.sockets": this.ctx.getWebSockets().length });
    if (socket.readyState === WebSocket.OPEN) socket.close(1001, "Quiet");
    // Closed first, so what its calls fail with is `ENDED`, not a cancel.
    this.#apply(socket, { kind: "close" });
    if (attached?.device && !this.connected()) {
      this.ctx.waitUntil(durable(this.env.PRESENCE, "network", (presence) => presence.linked(attached.device, false)).catch(() => {}));
    }
  }

  /** Arms the alarm for the first of the open calls' quiet deadlines, or clears it when no call is open. */
  async #watch() {
    let next = Infinity;
    for (const socket of this.ctx.getWebSockets()) {
      if (this.#sessions.get(socket)?.open.size) next = Math.min(next, this.#deadline(socket));
    }
    if (next === Infinity) await this.ctx.storage.deleteAlarm();
    else await this.ctx.storage.setAlarm(next);
  }

  /**
   * Calls `asked` on the device, with `body` as the bytes it takes, and gives what it answers. Fails at once, saying so,
   * where no run of the device's client is connected, and where the socket it went down ends before it's answered.
   * Nothing here times it out: its caller's wait is `asked.timeout`, which the device holds it to, and the platform's
   * own end of a request ends the rest. A device that stopped pinging is gone too, as the client itself takes the edge
   * to be after `QUIET` pings.
   */
  async call(asked: Asked, body?: ReadableStream<Uint8Array>): Promise<Answered> {
    const socket = this.#socket();
    say("edge link call", { "one.what": asked.what, "link.sockets": this.ctx.getWebSockets().length, "link.found": socket !== undefined });
    if (!socket) throw new Error("This device isn't connected to the network's edge: none of its programs is running, or its network is down.");
    if (this.#deadline(socket) <= Date.now()) {
      this.#gone(socket);
      throw new Error(ENDED);
    }
    const id = this.#next++;
    const session = this.#session(socket);
    const answered = new Promise<Answered>((answer, fail) => session.open.set(id, { caller: asked.id, answer, fail }));
    const result = answered.finally(() => {
      this.#ids.delete(asked.id);
      this.ctx.waitUntil(this.#watch().catch((error) => failing(error)));
    });
    this.#ids.set(asked.id, { id, socket });
    this.#apply(socket, { kind: "ask", id });
    this.ctx.waitUntil(this.#watch().catch((error) => failing(error)));
    const meta = { ...(asked.signed !== undefined && { "one/signed": asked.signed }), ...(asked.timeout !== undefined && { timeout: asked.timeout }) };
    const request = asked.tool
      ? { jsonrpc: "2.0", id, method: "tools/call", params: { name: asked.tool, arguments: asked.args ?? {}, _meta: meta } }
      : { jsonrpc: "2.0", id, method: "tools/call", params: { name: "runtime_op", arguments: { args: { app: asked.app, what: asked.what, args: asked.args ?? {} } }, _meta: meta } };
    try {
      if (!send(socket, JSON.stringify({ id, request, bytes: body !== undefined }))) throw new Error(ENDED);
      if (body) await this.#send(socket, id, body);
    } catch (error) {
      result.catch(() => {});
      this.cancel(asked.id);
      throw error;
    }
    return result;
  }

  /** Pushes a new global R2 access stamp, revoked device list, and signed member list to connected peer-capable sockets. */
  accessChanged(stamp: string, revoked: string[], members?: unknown) {
    const payload = JSON.stringify({ access: { stamp, revoked }, ...(members ? { members } : {}) });
    for (const socket of this.ctx.getWebSockets()) {
      const attached = socket.deserializeAttachment() as Attached | null;
      if (attached?.peer) send(socket, payload);
    }
  }

  /** Has the device drop the call its caller named `caller`, which fails with it. */
  cancel(caller: string) {
    const at = this.#ids.get(caller);
    if (at) this.#apply(at.socket, { kind: "cancel", id: at.id });
  }

  /** Closes all active WebSockets for this device when it is removed from the network. */
  disconnect(device: string) {
    const sockets = this.ctx.getWebSockets();
    for (const socket of sockets) {
      this.#apply(socket, { kind: "close" });
      socket.close(1008, "This device was removed.");
    }
    if (sockets.length) {
      this.ctx.waitUntil(durable(this.env.PRESENCE, "network", (presence) => presence.linked(device, false)).catch(() => {}));
    }
  }

  /** Sends a call's body, a frame at a time, and its end. The device going mid-body ends the call as a gone peer. */
  async #send(socket: WebSocket, id: number, body: ReadableStream<Uint8Array>) {
    for await (const chunk of body) {
      for (let at = 0; at < chunk.length; at += FRAME) {
        if (!send(socket, frame(id, chunk.subarray(at, at + FRAME)))) throw new Error(ENDED);
      }
    }
    if (!send(socket, frame(id, new Uint8Array()))) throw new Error(ENDED);
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    try {
      if (typeof message === "string") {
        let said: { id?: unknown; response?: Answered["response"]; bytes?: unknown };
        try {
          said = JSON.parse(message);
        } catch {
          return;
        }
        if (typeof said.id === "number") this.#apply(socket, { kind: "response", id: said.id, bytes: said.bytes === true }, said.response);
        return;
      }
      if (message.byteLength < 4) return;
      const id = new DataView(message).getUint32(0);
      this.#apply(socket, { kind: message.byteLength === 4 ? "end" : "chunk", id }, undefined, new Uint8Array(message, 4));
    } catch (error) {
      failing(error);
      throw error;
    }
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string, wasClean: boolean) {
    try {
      const attached = socket.deserializeAttachment() as Attached | null;
      say("edge link closed", { "one.device": attached?.device ?? "", "link.code": code, "link.reason": reason, "link.clean": wasClean });
      this.#apply(socket, { kind: "close" });
      socket.close();
      if (attached?.device && !this.connected()) {
        this.ctx.waitUntil(durable(this.env.PRESENCE, "network", (presence) => presence.linked(attached.device, false)).catch(() => {}));
      }
    } catch (error) {
      failing(error);
      throw error;
    }
  }

  async webSocketError(socket: WebSocket, error: unknown) {
    try {
      const attached = socket.deserializeAttachment() as Attached | null;
      say("edge link error", { "one.device": attached?.device ?? "", "link.error": String(error) });
      this.#apply(socket, { kind: "close" });
      if (attached?.device && !this.connected()) {
        this.ctx.waitUntil(durable(this.env.PRESENCE, "network", (presence) => presence.linked(attached.device, false)).catch(() => {}));
      }
    } catch (thrown) {
      failing(thrown);
      throw thrown;
    }
  }

  #session(socket: WebSocket): Session {
    let session = this.#sessions.get(socket);
    if (!session) this.#sessions.set(socket, (session = { calls: new Map(), open: new Map() }));
    return session;
  }

  /** Does what `calls.ts` says an `event` on `socket` is, with the `response` or `chunk` it came with. */
  #apply(socket: WebSocket, event: Event, response?: Answered["response"], chunk?: Uint8Array) {
    const session = this.#session(socket);
    const { calls, does } = step(session.calls, event);
    session.calls = calls;
    for (const one of does) this.#do(socket, session, one, response, chunk);
    if (event.kind === "close") this.#sessions.delete(socket);
  }

  #do(socket: WebSocket, session: Session, { id, what }: Do, response?: Answered["response"], chunk?: Uint8Array) {
    const open = session.open.get(id);
    if (!open) return;
    const gone = new Error(ENDED);
    switch (what) {
      case "answer":
        session.open.delete(id);
        open.answer({ response: response ?? {} });
        break;
      case "answer-with-bytes": {
        const { readable, writable } = new TransformStream<Uint8Array>();
        open.bytes = writable.getWriter();
        open.answer({ response: response ?? {}, bytes: readable });
        break;
      }
      case "write":
        open.bytes?.write(chunk!).catch(() => {});
        break;
      case "finish":
        session.open.delete(id);
        open.bytes?.close().catch(() => {});
        break;
      case "fail":
        session.open.delete(id);
        open.fail(socket.readyState === WebSocket.OPEN ? new Error("The call was cancelled.") : gone);
        break;
      case "abort":
        session.open.delete(id);
        open.bytes?.abort(socket.readyState === WebSocket.OPEN ? new Error("The call was cancelled.") : gone).catch(() => {});
        break;
      case "stop":
        send(socket, JSON.stringify({ id, cancel: true }));
        break;
    }
  }
}

/**
 * Calls `what` of `app` on `device`, as `who` (`users/<name>`) asked it, which the device does only if it's one of
 * `who`'s own and the signed grant says so (`client::signed`): the grant is the edge's, from the app that signs people
 * in (`Env.WHO`, `mcp/mcp.ts`), which knows whose each device is. `body` is the bytes the call takes; what it answers
 * comes with its bytes, as a stream. A device that isn't `who`'s, or isn't connected, is an error saying which. `signal`
 * aborting, as a request does when its caller goes away, cancels the call.
 */
export async function callDevice(
  env: Env,
  who: string | null,
  origin: string,
  device: string,
  asked: Omit<Asked, "signed" | "id"> & { id?: string },
  body?: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
  options?: { subject?: string | null },
): Promise<Answered> {
  if (!env.WHO?.attest) throw new Error("This network has no app that signs people in.");
  const target = await cachedDevice(env, origin, device);
  if (!target) throw new Error(`${device} isn't a device of ${who ?? "this network"}'s.`);
  if (who !== null && target.who !== who) {
    const owner = options?.subject === "network" && (await cachedOwners(env)).includes(who);
    if (!owner) throw new Error(`${device} isn't a device of ${who}'s.`);
  }
  const id = asked.id ?? crypto.randomUUID();
  const signed =
    who === null
      ? undefined
      : await env.WHO.attest(
          target.who,
          device,
          asked.tool ? `${asked.app}_${asked.tool}` : "runtime_op",
          asked.tool ? ((asked.args as Record<string, unknown>) ?? {}) : { app: asked.app, what: asked.what, args: asked.args ?? {} },
        );
  // Its caller going away has the device drop it (`cancel`): an AbortSignal doesn't cross to the object.
  signal?.addEventListener("abort", () => void durable(env.LINK, device, (link) => link.cancel(id)).catch(() => {}), { once: true });
  try {
    return await durable(env.LINK, device, (link) => link.call({ ...asked, id, signed }, body), { repeat: false });
  } catch (error) {
    // The connection to the object broke, and the runtime can't tell whether it ran the call: it fails as `retryable`,
    // and is not run again, as it may have (`repeat: false`), so the call ends as one to a connection that did.
    // https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
    if (transient(error)) throw new Error(ENDED);
    throw error;
  }
}
