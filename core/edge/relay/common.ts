// Shared protocol version and device presence lookup.
import protocol from "../../protocol.json";
import { durable } from "../durable.ts";

export interface Protocol {
  oldest: number;
  newest: number;
}

export const SPEAKS: Protocol = protocol;

/**
 * Sends `data` to `socket` if it is still open, and says whether it did. A Durable Object runs one event at a time, so a
 * socket that's open as this reads it is open as the send runs. A socket this closed still gets the messages queued
 * before the close, and a send on one throws "Can't call WebSocket send() after close()": every send to a socket in the
 * relay goes through here, and a caller that is waiting on the send ends as a gone peer where it says no.
 */
export function send(socket: WebSocket, data: string | ArrayBuffer | ArrayBufferView): boolean {
  if (socket.readyState !== WebSocket.OPEN) return false;
  socket.send(data);
  return true;
}

export interface Presence {
  connected: boolean;
  last_seen?: number;
}

/** Returns presence state for each requested device key, or null if never seen. */
export async function presence(env: Env, keys: string[]): Promise<Record<string, Presence | null>> {
  using found = await durable(env.PRESENCE, "network", (p) => p.presence(keys));
  return Object.fromEntries(Object.entries(found));
}
