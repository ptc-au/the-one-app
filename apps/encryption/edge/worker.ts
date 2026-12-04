// The encryption app's edge function. A server that holds an encrypted artifact's keys encrypts them to the edge's key
// too (`edge`), and keeps that beside the artifact's blobs, which only the edge opens. A server that holds none asks
// here for them, for a call of the artifact's owner's (`open`): the edge encrypts them again to that server, which holds
// them for that call alone. Each ask is signed with the server's key (`OneCore.Edge.ask!/2`).
import { env } from "cloudflare:workers";

declare global {
  namespace Cloudflare {
    /** What the edge gives every app's part (`core/edge/edge.js`). */
    interface Env {
      NETWORK: {
        servers(): Promise<string[]>;
        verifiedKey(url: string, headers: Record<string, string>, body: string): Promise<string | null>;
        unsigned(url: string, headers: Record<string, string>): Promise<Response>;
      };
      WHO: {
        machine(): Promise<{ edge: string; x_wing: string }>;
        keysOpened(keyed: string, slot: string, server: string, published: string, signed: unknown): Promise<{ sealed: string; unproven?: string } | { error: string }>;
      };
    }
  }
}

/** Says in the network's telemetry what keys were handed, to which server, and why it was asked for nobody's call. */
function said(what: string, attributes: Record<string, string>) {
  console.log(JSON.stringify({ telemetry: { name: what, attributes } }));
}

/** What a server of the network asks of the encryption app's edge (`/encryption/keys/<what>`), signed with its key. */
async function keys(request: Request, what: string) {
  const body = await request.text();
  const server = await env.NETWORK.verifiedKey(request.url, Object.fromEntries(request.headers), body);
  if (!server) return env.NETWORK.unsigned(request.url, Object.fromEntries(request.headers));
  if (!(await env.NETWORK.servers()).includes(server)) return Response.json({ error: "Only a server of the network asks this" }, { status: 403 });
  if (what === "edge") return Response.json(await env.WHO.machine());
  if (what !== "open") return Response.json({ error: `The encryption app's edge does edge or open, not ${what}.` }, { status: 404 });
  const { keyed, slot, x_wing, signed } = JSON.parse(body) as { keyed: string; slot: string; x_wing: string; signed?: unknown };
  const opened = await env.WHO.keysOpened(String(keyed), String(slot), server, String(x_wing), signed);
  if ("error" in opened) return Response.json(opened, { status: 422 });
  said(opened.unproven ? "one.encryption.unproven" : "one.encryption.opened", { "one.artifact": String(keyed), "one.server": server, ...(opened.unproven && { "one.why": opened.unproven }) });
  return Response.json(opened);
}

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/encryption/keys/") && request.method === "POST") return keys(request, url.pathname.slice("/encryption/keys/".length));
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler;
