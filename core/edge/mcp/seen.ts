// What an assistant let in over HTTP has seen of each app's data (`_meta.session`), which a server answers no older
// than (`OneCore.Call.session/2`), as Cosmos DB's session token is kept: `one` keeps it in a file and the web page in
// memory, and an assistant, which says nothing of it, has it kept here, so it never sees its own write missing or
// anything go back, whichever server answers it.
import { DurableObject } from "cloudflare:workers";

/** Each key's newest number, of what was seen and what's said now. */
export function newest(seen: Record<string, number>, said: unknown): Record<string, number> {
  const newest = { ...seen };
  if (typeof said !== "object" || said === null) return newest;
  for (const [key, number] of Object.entries(said)) if (typeof number === "number" && !(newest[key] >= number)) newest[key] = number;
  return newest;
}

/** One assistant's: what it has seen, by the device it is, which `/mcp` says with each request and takes from each answer. */
export class Seen extends DurableObject<Env> {
  async seen(): Promise<Record<string, number>> {
    return (await this.ctx.storage.get<Record<string, number>>("seen")) ?? {};
  }

  async saw(said: Record<string, number>): Promise<void> {
    await this.ctx.storage.put("seen", newest(await this.seen(), said));
  }
}
