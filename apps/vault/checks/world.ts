// The world outside the Vault, for its checks: what the edge and the other apps answer its bindings, each an `ask` of
// the model checker's (`tooling/explore/runtime.ts`). The Vault itself runs on the real runtime.
import { runtime } from "../../../../tooling/explore/runtime.ts";

export const rt = runtime(new URL("..", import.meta.url).pathname);

export const ALICE = "users/alice";

export interface World {
  notified: string[];
  /** Whether Alice allowed her apps to use her items while she's away (`vault_use`). */
  granted: boolean;
  /** Codes the service gave tokens for, each once (RFC 6749 4.1.2). */
  spent: Set<string>;
  /** What each use of a secret while nobody asked answered, in the order the edge gave it. */
  used: ("used" | "refused")[];
  /** Each artifact of the Vault's and its blobs (`env.BLOBS`). */
  artifacts: Map<string, Map<string, string>>;
}

/** `env.SECRETS` refuses a use where no call its person's device signed and no `vault_use` grant covers it. */
class Away extends Error {
  override readonly name = "StatusError";
  readonly code = "permission_denied";
  readonly reason = "VAULT_AWAY";
}

/** What the edge seals: each field's value, which only its hash tells apart. */
const sealed = (item: string, fields: Record<string, unknown>) =>
  Object.fromEntries(
    Object.entries(fields).map(([name, value]) => [name, { sealed: `sealed:${item}:${name}:${JSON.stringify(value)}`, length: 8, sha256: Bun.hash(JSON.stringify(value)).toString(16) }]),
  );

/** A new run: Alice's Vault empty but for what `rows` writes, and the world as it is before anything happens. */
export async function world(...rows: string[]): Promise<World> {
  const w: World = { notified: [], granted: false, spent: new Set(), used: [], artifacts: new Map() };
  const away = (asked: boolean) => {
    if (!asked && !w.granted) throw new Away("nobody asked, and nothing allows it");
  };
  const asked = (caller: Record<string, any> | null) => caller?.device !== undefined;
  const blob = (name: string) => ({ name });
  await rt.reset({
    "secrets.seal": ({ item, fields }) => sealed(item, fields),
    "secrets.token": ({ item, request }) => {
      const code = request.form.code ?? "";
      if (w.spent.has(code)) return { status: 400, error: "invalid_grant" };
      w.spent.add(code);
      return { status: 200, sealed: { access_token: { sealed: `at:${code}:${item}`, length: 8, sha256: "00000000" } }, expiresIn: 3600, claims: {} };
    },
    "secrets.fetch": (_, { caller }) => {
      try {
        away(asked(caller));
      } catch (why) {
        if (!asked(caller)) w.used.push("refused");
        throw why;
      }
      if (!asked(caller)) w.used.push("used");
      return { status: 200, headers: {}, body: "ok" };
    },
    "secrets.jwt": (_, { caller }) => (away(asked(caller)), "jwt"),
    "secrets.handOver": () => "sealed",
    "secrets.crypt": () => "",
    "apps.list": () => [{ name: "gmail", app: "gmail", for: ALICE, title: "Gmail", category: "Connectors", icon: null, code: "c", trusted: true, hooks: [] }],
    "apps.deployed": () => [],
    "apps.call": ({ app, tool, args }) => {
      if (app === "notifications" && tool === "send") w.notified.push(String(args.title));
      if (tool === "oauth_client") return { client_id: "client" };
      return {};
    },
    "hooks.collect": () => ({}),
    "blobs.open": ({ name }) => {
      if (!w.artifacts.has(name)) throw Object.assign(new Error("No such artifact."), { name: "RefusedError" });
      return blob(name);
    },
    "blobs.create": ({ id }) => {
      const name = `${ALICE}/made/vault/${id}`;
      if (!w.artifacts.has(name)) w.artifacts.set(name, new Map());
      return blob(name);
    },
    "blobs.head": ({ artifact, key }) => (w.artifacts.get(artifact)?.has(key) ? { key, size: 0, etag: "e" } : null),
    "blobs.put": ({ artifact, key, body }) => (w.artifacts.get(artifact)!.set(key, body), { key, size: body.length, etag: "e" }),
  });
  for (const row of rows) await rt.sql(ALICE, row);
  return w;
}
