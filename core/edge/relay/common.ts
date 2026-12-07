// Shared protocol version and device presence lookup.
import protocol from "../../protocol.json";
import { durable } from "../durable.ts";

export interface Protocol {
  oldest: number;
  newest: number;
}

export const SPEAKS: Protocol = protocol;

export interface Presence {
  connected: boolean;
  last_seen?: number;
}

/** Returns presence state for each requested device key, or null if never seen. */
export async function presence(env: Env, keys: string[]): Promise<Record<string, Presence | null>> {
  using found = await durable(env.PRESENCE, "network", (p) => p.presence(keys));
  return Object.fromEntries(Object.entries(found));
}
