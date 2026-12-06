// Encryption's edge piece: holds encrypted artifacts' keys encrypted to the edge's key (`edge`), hands them to a
// server for one call of the artifact's owner's (`open`), and re-encrypts a secret a person typed to the server that
// keeps it (`secret`). Each ask is signed with the server's key (`core/runtime/src/bindings/edge.rs`).
// A group's are handed for a call signed by someone in the group now (`member`), whatever they kept of it once they left.
import { networkOf } from "../presigner/presigner.ts";
import { member, Refused, type Signer } from "../vault/fetch.ts";

/** Says in the network's telemetry what keys were handed, to which server, and why it was asked for nobody's call. */
function said(what: string, attributes: Record<string, string>) {
  console.log(JSON.stringify({ telemetry: { name: what, attributes } }));
}

/**
 * Why what's of `owner` isn't handed for a call its `signer` signed: they aren't in the group now, or no server said
 * who is. `null` where it's handed: anyone's but a group's, or one nobody signed for, which says it's `unproven`.
 */
async function outside(network: ReturnType<typeof networkOf>, owner: string, signer: Signer | undefined) {
  if (!owner.startsWith("groups/") || !signer) return null;
  try {
    return (await member({ NETWORK: network }, owner, signer)) ? null : Response.json({ error: `${signer.who} isn't in ${owner}.` }, { status: 403 });
  } catch (error) {
    if (error instanceof Refused) return Response.json({ error: error.message }, { status: error.status });
    throw error;
  }
}

/** What a server of the network asks of encryption's edge (`/encryption/keys/<what>`), signed with its key. */
async function keys(request: Request, env: Env, what: string) {
  if (!env.WHO) return Response.json({ error: "Sign-In isn't on this network's edge" }, { status: 503 });
  const network = networkOf(env);
  const body = await request.text();
  const server = await network.verifiedKey(request.url, Object.fromEntries(request.headers), body);
  if (!server) return network.unsigned(request.url, Object.fromEntries(request.headers));
  if (!(await network.servers()).includes(server)) return Response.json({ error: "Only a server of the network asks this" }, { status: 403 });
  if (what === "edge") return Response.json(await env.WHO.machine!());
  if (what === "secret") {
    const { sealed, x_wing, signed, owner } = JSON.parse(body) as { sealed: string; x_wing: string; signed?: unknown; owner: string };
    const opened = await env.WHO.secretOpened!(String(sealed), server, String(x_wing), signed, String(owner));
    if ("error" in opened) return Response.json(opened, { status: 422 });
    const refused = await outside(network, String(owner), opened.unproven ? undefined : opened.signer);
    if (refused) return refused;
    if (opened.unproven) said("one.encryption.unproven", { "one.secret": String(owner), "one.server": server, "one.why": opened.unproven });
    return Response.json({ sealed: opened.sealed, ...(opened.unproven && { unproven: opened.unproven }) });
  }
  if (what !== "open") return Response.json({ error: `Encryption's edge does edge, open or secret, not ${what}.` }, { status: 404 });
  const { keyed, slot, x_wing, signed } = JSON.parse(body) as { keyed: string; slot: string; x_wing: string; signed?: unknown };
  const opened = await env.WHO.keysOpened!(String(keyed), String(slot), server, String(x_wing), signed);
  if ("error" in opened) return Response.json(opened, { status: 422 });
  const refused = await outside(network, String(keyed).match(/^((?:users|groups)\/[^/]+|network)\//)?.[1] ?? "", opened.unproven ? undefined : opened.signer);
  if (refused) return refused;
  said(opened.unproven ? "one.encryption.unproven" : "one.encryption.opened", { "one.artifact": String(keyed), "one.server": server, ...(opened.unproven && { "one.why": opened.unproven }) });
  return Response.json({ sealed: opened.sealed, ...(opened.unproven && { unproven: opened.unproven }) });
}

export default {
  async fetch(request: Request, env: Env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/encryption/keys/") && request.method === "POST") return keys(request, env, url.pathname.slice("/encryption/keys/".length));
    return new Response("Not found", { status: 404 });
  },
} satisfies ExportedHandler<Env>;
