// The network's relay as a Durable Object: iroh's relay protocol (`iroh-relay`'s `protos/`, version 1 and 2), spoken over
// hibernatable WebSockets, so devices that can't reach each other directly still do (`core/client/src/transport.rs`).
//
// One object for the network: a device's socket stays open and hibernates between frames, and a datagram one device
// sends to another is passed on to the other's socket as it comes, with only its frame type and key changed.
//
// A device reaches it at `/relay` (or `/relay?relay=edge` for clients that list both relay URLs). Whoever connects
// proves it holds its endpoint's key by iroh's challenge, and the network admits it by the token it shows (`admits`),
// so a datagram goes only between the network's own, which are also the devices that say here which are connected
// (`Presence.relayed`). Sockets are keyed by `(endpoint, slot)` where `slot` is the `relay` query param, so a client
// whose RelayMap lists both `/relay` and `/relay?relay=edge` can hold both without kicking itself off, while datagrams
// cross slots whenever a peer is only on the other URL.
import { DurableObject } from "cloudflare:workers";
import { blake3 } from "@noble/hashes/blake3.js";
import { failing, hex } from "../ask.ts";
import { durable, transient } from "../durable.ts";
import { admits } from "../network.ts";
import { send } from "./common.ts";

/** What each of iroh's frames starts with, its type (`FrameType`, as a one-byte QUIC varint). */
const SERVER_CHALLENGE = 0;
const CLIENT_AUTH = 1;
const SERVER_CONFIRMS_AUTH = 2;
const SERVER_DENIES_AUTH = 3;
const CLIENT_TO_RELAY_DATAGRAM = 4;
const CLIENT_TO_RELAY_DATAGRAM_BATCH = 5;
const RELAY_TO_CLIENT_DATAGRAM = 6;
const RELAY_TO_CLIENT_DATAGRAM_BATCH = 7;
const ENDPOINT_GONE = 8;
const PING = 9;
const PONG = 10;
const STATUS = 13;
/** `Status::SameEndpointIdConnected`, which a version 2 client is told as another connects with its key. */
const SAME_ENDPOINT_ID_CONNECTED = 1;

/** The largest frame iroh sends: a datagram of at most 64 KiB, its type and key (`MAX_PACKET_SIZE`). */
const MAX_FRAME = 64 * 1024 + 64;
/** How often a connection is checked for silence or token expiry, in ms. */
const LOOK = 120_000;
/** A connection silent for this long is gone: two looks, where iroh pings its relay every 15 s (`PING_INTERVAL`), so a
 *  live one has said something many times over in between. */
const SILENT = 2 * LOOK;
/** How many endpoints a connection may have sent to, which are told as it ends: what a socket's attachment holds. */
const PEERS = 30;

/** What a socket's attachment keeps through hibernation: where its handshake is, and who it is once it's through.
 *  `at` and `heard` are what the look reads after this object was evicted: when it was opened, and when it last pinged. */
type Attached =
  | { state: "challenge"; challenge: string; token: string | null; version: 1 | 2; slot?: string; at: number }
  | { state: "open"; key: string; device: string | null; tools: boolean | undefined; until: number | undefined; version: 1 | 2; slot?: string; peers: string[]; heard?: number };

const frame = (type: number, ...parts: Uint8Array[]) => {
  const out = new Uint8Array(1 + parts.reduce((total, part) => total + part.length, 0));
  out[0] = type;
  let at = 1;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** What iroh signs of a challenge: `blake3::derive_key("iroh-relay handshake v1 challenge signature", challenge)`. */
const signed = (challenge: Uint8Array) => blake3(challenge, { context: new TextEncoder().encode("iroh-relay handshake v1 challenge signature") });

export class Relay extends DurableObject<Env> {
  /** The open sockets by their endpoint's key and relay query slot, made again from their attachments as this wakes. */
  open: Map<string, Map<string, WebSocket>> | undefined;
  /** When each socket last said anything, since this woke. */
  heard = new WeakMap<WebSocket, number>();

  async fetch(request: Request) {
    const offered = (request.headers.get("sec-websocket-protocol") ?? "").split(",").map((one) => one.trim());
    const version = offered.includes("iroh-relay-v2") ? 2 : offered.includes("iroh-relay-v1") ? 1 : 0;
    if (request.headers.get("upgrade")?.toLowerCase() !== "websocket" || !version) return new Response("The relay is spoken over a WebSocket, as iroh-relay-v1 or v2", { status: 426 });
    const url = new URL(request.url);
    const slot = url.searchParams.get("relay") ?? "";
    const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
    const token = bearer ?? url.searchParams.get("token");
    const { 0: client, 1: server } = new WebSocketPair();
    this.ctx.acceptWebSocket(server);
    const challenge = crypto.getRandomValues(new Uint8Array(16));
    server.serializeAttachment({ state: "challenge", challenge: hex.encode(challenge), token, version, slot, at: Date.now() } satisfies Attached);
    send(server, frame(SERVER_CHALLENGE, challenge));
    return new Response(null, { status: 101, webSocket: client, headers: { "sec-websocket-protocol": `iroh-relay-v${version}` } });
  }

  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer) {
    try {
      this.heard.set(socket, Date.now());
      if (typeof message === "string" || message.byteLength > MAX_FRAME || message.byteLength < 1) return socket.close(1003, "A frame is binary and at most 64 KiB");
      const bytes = new Uint8Array(message);
      const attached = socket.deserializeAttachment() as Attached | null;
      if (attached?.state === "challenge") return await this.authenticate(socket, attached, bytes);
      if (attached?.state !== "open") return socket.close(1002, "No handshake");
      switch (bytes[0]) {
        case CLIENT_TO_RELAY_DATAGRAM:
        case CLIENT_TO_RELAY_DATAGRAM_BATCH: {
          if (bytes.length < 1 + 32 + 1) return socket.close(1002, "A datagram frame is too short");
          const to = hex.encode(bytes.subarray(1, 33));
          const bySlot = (await this.sockets()).get(to);
          const slot = attached.slot ?? "edge";
          const isOpen = (s?: WebSocket) => (s?.readyState === WebSocket.OPEN ? s : undefined);
          const peer = isOpen(bySlot?.get(slot)) ?? [...(bySlot?.values() ?? [])].find(isOpen);
          if (!peer) return;
          // The frame is passed on as it came, with its type and whom it's from: ECN, segment size and contents as they are.
          const out = bytes.slice();
          out[0] = bytes[0] === CLIENT_TO_RELAY_DATAGRAM ? RELAY_TO_CLIENT_DATAGRAM : RELAY_TO_CLIENT_DATAGRAM_BATCH;
          out.set(hex.decode(attached.key), 1);
          send(peer, out);
          if (!attached.peers.includes(to) && attached.peers.length < PEERS) socket.serializeAttachment({ ...attached, peers: [...attached.peers, to] } satisfies Attached);
          return;
        }
        case PING:
          if (bytes.length === 9) {
            // A ping is what a device says while it has nothing else to say, so the look keeps it through hibernation:
            // this object is evicted between looks, and a socket it cannot place in time is one it cannot take for
            // quiet (10 Dec: a device's host went off, and the relay went on counting it for 33 minutes until its
            // token ended).
            socket.serializeAttachment({ ...attached, heard: Date.now() } satisfies Attached);
            send(socket, frame(PONG, bytes.subarray(1)));
          }
          return;
        case PONG:
          return;
        default:
          return socket.close(1002, "Unknown frame");
      }
    } catch (error) {
      failing(error);
      throw error;
    }
  }

  /** The client's answer to the challenge: it holds its endpoint's key, and the network admits it. */
  async authenticate(socket: WebSocket, attached: Extract<Attached, { state: "challenge" }>, bytes: Uint8Array) {
    const deny = (reason: string) => {
      const why = new TextEncoder().encode(reason);
      if (send(socket, frame(SERVER_DENIES_AUTH, new Uint8Array([why.length]), why))) socket.close(1008, reason);
    };
    // `ClientAuth`: its type, the key, and the signature as postcard's bytes (a length, 64, and the signature).
    if (bytes[0] !== CLIENT_AUTH || bytes.length !== 1 + 32 + 1 + 64 || bytes[33] !== 64) return deny("signature invalid");
    const key = bytes.subarray(1, 33);
    const verified = await crypto.subtle
      .importKey("raw", key, "Ed25519", false, ["verify"])
      .then((verifying) => crypto.subtle.verify("Ed25519", verifying, bytes.subarray(34), signed(hex.decode(attached.challenge))))
      .catch(() => false);
    if (!verified) return deny("signature invalid");
    const endpoint = hex.encode(key);
    const admitted = await admits(this.env, endpoint, attached.token);
    if (!admitted) return deny("This network doesn't know you");
    // A run of a client is for the device its token names, and a server for itself, which isn't a device.
    const shown = (attached.token ?? "").split(".");
    const device = admitted.until === undefined ? null : (shown[1] ?? endpoint);
    const tools = admitted.until === undefined || shown[3] === undefined ? undefined : shown[3] === "tools";
    const slot = attached.slot ?? "edge";
    const sockets = await this.sockets();
    // A client that goes while it's being admitted, as one does when it's started and stopped, leaves nothing to answer.
    if (socket.readyState !== WebSocket.OPEN) return;
    let bySlot = sockets.get(endpoint);
    if (!bySlot) sockets.set(endpoint, (bySlot = new Map()));
    const before = bySlot.get(slot);
    if (before && before !== socket) {
      // Another connection holds this key on the same relay URL: it's told so, and ends, as iroh's relay does.
      // A connection that closed before its close event woke this has nothing to be told: it's gone, as a peer that isn't open is.
      const was = before.deserializeAttachment() as Attached;
      if (was.state === "open" && was.version === 2) send(before, frame(STATUS, new Uint8Array([SAME_ENDPOINT_ID_CONNECTED])));
      bySlot.delete(slot);
      before.close(1000, "Another endpoint connected with the same endpoint id");
    }
    // A connection that went while it was being admitted is gone, and leaves nothing to register or answer.
    if (!send(socket, frame(SERVER_CONFIRMS_AUTH))) return;
    socket.serializeAttachment({ state: "open", key: endpoint, device, tools, until: admitted.until, version: attached.version, slot, peers: [] } satisfies Attached);
    bySlot.set(slot, socket);
    // In Telemetry as a span of its own: who connects, so a device that's relayed here is told from one that isn't.
    console.log(JSON.stringify({ telemetry: { name: "edge relay connected", start: Date.now(), end: Date.now(), attributes: { "one.run": endpoint, ...(device && { "one.device": device }) } } }));
    await this.look(true);
  }

  async webSocketClose(socket: WebSocket) {
    try {
      await this.gone(socket);
    } catch (error) {
      failing(error);
      throw error;
    }
  }

  async webSocketError(socket: WebSocket) {
    try {
      await this.gone(socket);
    } catch (error) {
      failing(error);
      throw error;
    }
  }

  /** `socket` ended: whoever it sent to is told it's gone once no slot remains open, and the network's `Presence` is told who's connected. */
  async gone(socket: WebSocket) {
    const attached = socket.deserializeAttachment() as Attached | null;
    if (attached?.state !== "open") return;
    const slot = attached.slot ?? "edge";
    const sockets = await this.sockets();
    const bySlot = sockets.get(attached.key);
    if (bySlot?.get(slot) === socket) bySlot.delete(slot);
    else return;
    if (bySlot.size === 0) {
      sockets.delete(attached.key);
      const gone = frame(ENDPOINT_GONE, hex.decode(attached.key));
      for (const peer of attached.peers) {
        const peerSlots = sockets.get(peer);
        if (!peerSlots) continue;
        for (const other of peerSlots.values()) send(other, gone);
      }
    }
    await this.report();
    // Cancel the idle check alarm once no sockets remain so the DO stays hibernated.
    if (this.ctx.getWebSockets().length === 0) {
      await this.ctx.storage.deleteAlarm();
    }
  }

  /** The open sockets by their endpoint's key and relay query slot. */
  async sockets() {
    if (!this.open) {
      this.open = new Map();
      for (const socket of this.ctx.getWebSockets()) {
        const attached = socket.deserializeAttachment() as Attached | null;
        if (attached?.state === "open" && socket.readyState === WebSocket.OPEN) {
          let bySlot = this.open.get(attached.key);
          if (!bySlot) this.open.set(attached.key, (bySlot = new Map()));
          bySlot.set(attached.slot ?? "edge", socket);
        }
      }
    }
    return this.open;
  }

  /** Tells `Presence` which devices are connected here, and sets the next look. */
  async look(report: boolean) {
    if (report) await this.report();
    await this.ctx.storage.setAlarm(Date.now() + LOOK);
  }

  /** The devices connected here, by the runs of each that answers its own tools, as a server says what its relay has (`Presence.connected`). */
  async report() {
    const devices: Record<string, string[]> = {};
    for (const [key, bySlot] of await this.sockets()) {
      const socket = [...bySlot.values()].find((s) => s.readyState === WebSocket.OPEN);
      if (!socket) continue;
      const attached = socket.deserializeAttachment() as Attached;
      if (attached.state !== "open" || attached.device === null) continue;
      const runs = (devices[attached.device] ??= []);
      if (attached.tools !== false && !runs.includes(key)) runs.push(key);
    }
    try {
      await durable(this.env.PRESENCE, "network", (presence) => presence.relayed(devices));
    } catch (error) {
      // The next look reports again, and a connection that broke isn't repeated by a call that may have reached the
      // object: https://developers.cloudflare.com/durable-objects/best-practices/error-handling/
      if (!transient(error)) throw error;
      failing(error);
    }
  }

  /** Closes active relay sockets belonging to any removed device key. */
  async disconnect(devices: string[]) {
    if (!devices.length) return;
    const removed = new Set(devices);
    let closed = false;
    for (const socket of this.ctx.getWebSockets()) {
      const attached = socket.deserializeAttachment() as Attached | null;
      if (attached?.state === "open" && (removed.has(attached.key) || (attached.device !== null && removed.has(attached.device)))) {
        socket.close(1008, "This device was removed.");
        await this.gone(socket);
        closed = true;
      }
    }
    if (closed) await this.report();
  }

  /** Closes a connection that's quiet for `SILENT`, and one whose token ended, as the network's relay does. */
  async alarm() {
    const now = Date.now();
    // Armed first: where a look below throws, the next one is still set.
    if (this.ctx.getWebSockets().length) await this.ctx.storage.setAlarm(now + LOOK);
    let closed = false;
    for (const socket of this.ctx.getWebSockets()) {
      const attached = socket.deserializeAttachment() as Attached | null;
      // What it last said: from this object's memory, or where it was evicted since, from what its last ping kept.
      const last = this.heard.get(socket) ?? (attached?.state === "open" ? attached.heard : undefined);
      const quiet = attached?.state === "open" && last !== undefined && now - last > SILENT;
      const ended = attached?.state === "open" && attached.until !== undefined && attached.until <= now;
      // One that never finished its handshake is closed at the next look.
      const unfinished = attached?.state === "challenge" && now - attached.at > LOOK;
      if (socket.readyState === WebSocket.OPEN && (quiet || ended || unfinished)) {
        socket.close(1001, ended ? "Its token ended" : "Quiet");
        await this.gone(socket);
        closed = true;
      }
    }
    if (closed) await this.report();
  }
}
