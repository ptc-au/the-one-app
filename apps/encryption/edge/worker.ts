// The encryption app's edge function. A server that holds an encrypted artifact's keys encrypts them to the edge's key
// too (`edge`), and keeps that beside the artifact's blobs, which only the edge opens. A server that holds none asks
// here for them, for a call of the artifact's owner's (`open`): the edge encrypts them again to that server, which holds
// them for that call alone. A secret a person typed, which their device encrypted to the edge, it encrypts again to the
// server that keeps it, for their call (`secret`). Each ask is signed with the server's key
// (`core/runtime/src/bindings/edge.rs`).
// A group's are handed for a call signed by someone in the group now (`member`), whatever they kept of it once they left.
import { env } from "cloudflare:workers";
import { member, Refused, type Signer } from "../../../apps/vault/edge/fetch.ts";

declare global {
  namespace Cloudflare {
    /** What the edge gives every app's part (`core/edge/edge.js`). */
    interface Env {
      NETWORK: {
        servers(): Promise<string[]>;
        forward(message: string): Promise<{ answer: string } | null>;
        verifiedKey(url: string, headers: Record<string, string>, body: string): Promise<string | null>;
        unsigned(url: string, headers: Record<string, string>): Promise<Response>;
      };
      WHO: {
        machine(): Promise<{ edge: string; x_wing: string }>;
        keysOpened(keyed: string, slot: string, server: string, published: string, signed: unknown): Promise<{ sealed: string; unproven?: string; signer?: Signer } | { error: string }>;
        secretOpened(sealed: string, server: string, published: string, signed: unknown, owner: string): Promise<{ sealed: string; unproven?: string; signer?: Signer } | { error: string }>;
      };
    }
  }
}

/** Says in the network's telemetry what keys were handed, to which server, and why it was asked for nobody's call. */
function said(what: string, attributes: Record<string, string>) {
  console.log(JSON.stringify({ telemetry: { name: what, attributes } }));
}

/**
 * Why what's of `owner` isn't handed for a call its `signer` signed: they aren't in the group now, or no server said
 * who is. `null` where it's handed: anyone's but a group's, or one nobody signed for, which says it's `unproven`.
 */
async function outside(owner: string, signer: Signer | undefined) {
  if (!owner.startsWith("groups/") || !signer) return null;
  try {
    return (await member(env, owner, signer)) ? null : Response.json({ error: `${signer.who} isn't in ${owner}.` }, { status: 403 });
  } catch (error) {
    if (error instanceof Refused) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}

/** What a server of the network asks of the encryption app's edge (`/encryption/keys/<what>`), signed with its key. */
async function keys(request: Request, what: string) {
  const body = await request.text();
  const server = await env.NETWORK.verifiedKey(request.url, Object.fromEntries(request.headers), body);
  if (!server) return env.NETWORK.unsigned(request.url, Object.fromEntries(request.headers));
  if (!(await env.NETWORK.servers()).includes(server)) return Response.json({ error: "Only a server of the network asks this" }, { status: 403 });
  if (what === "edge") return Response.json(await env.WHO.machine());
  if (what === "secret") {
    const { sealed, x_wing, signed, owner } = JSON.parse(body) as { sealed: string; x_wing: string; signed?: unknown; owner: string };
    const opened = await env.WHO.secretOpened(String(sealed), server, String(x_wing), signed, String(owner));
    if ("error" in opened) return Response.json(opened, { status: 422 });
    const refused = await outside(String(owner), opened.unproven ? undefined : opened.signer);
    if (refused) return refused;
    if (opened.unproven) said("one.encryption.unproven", { "one.secret": String(owner), "one.server": server, "one.why": opened.unproven });
    return Response.json({ sealed: opened.sealed, ...(opened.unproven && { unproven: opened.unproven }) });
  }
  if (what !== "open") return Response.json({ error: `The encryption app's edge does edge, open or secret, not ${what}.` }, { status: 404 });
  const { keyed, slot, x_wing, signed } = JSON.parse(body) as { keyed: string; slot: string; x_wing: string; signed?: unknown };
  const opened = await env.WHO.keysOpened(String(keyed), String(slot), server, String(x_wing), signed);
  if ("error" in opened) return Response.json(opened, { status: 422 });
  const refused = await outside(String(keyed).match(/^((?:users|groups)\/[^/]+|network)\//)?.[1] ?? "", opened.unproven ? undefined : opened.signer);
  if (refused) return refused;
  said(opened.unproven ? "one.encryption.unproven" : "one.encryption.opened", { "one.artifact": String(keyed), "one.server": server, ...(opened.unproven && { "one.why": opened.unproven }) });
  return Response.json({ sealed: opened.sealed, ...(opened.unproven && { unproven: opened.unproven }) });
}

export default {
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/encryption/keys/") && request.method === "POST") return keys(request, url.pathname.slice("/encryption/keys/".length));
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler;
