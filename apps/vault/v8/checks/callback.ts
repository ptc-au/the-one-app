// A sign-in's browser coming back twice with one code, in every interleaving: `bun tooling/explore/explore.ts apps/vault/v8/checks/callback.ts`.
//
// The service sends its person's browser back to the Vault's callback (`oauth_callback`, the real one, over
// `world.ts`), and it comes back twice with the same code, as a reload or a back button does, with a call stopping at
// any step and the network losing the request to the service's token address, or its answer. The service gives
// tokens for a code once (RFC 6749 4.1.2). After each interleaving: the code was sent once at most; a sign-in that
// ended says how it did, never `failed` where its item was signed in with the code's tokens nor `ok` where it wasn't;
// and its page, asked once the sign-in has waited too long, says `ok` wherever its item was signed in.
import { clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { ALICE, call, vault, world, type World } from "./world.ts";

const STATE = `${btoa(ALICE).replaceAll("=", "")}.state`;
const BROWSER = "b".repeat(32);
const linkHash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${ALICE}/${STATE}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const LINK = { kind: "link", link: `${ALICE}/links/${linkHash}` };

async function begun(): Promise<World> {
  const w = world();
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(BROWSER)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const service = { name: "Google", authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token", scopes: [], hosts: ["gmail.googleapis.com"], client: "Google client", params: {} };
  w.sql.query("insert into sign_ins (state, verifier, service, app, item, at, began, apps, browser) values (?, 'v', ?, 'gmail', 'Google', ?, '{\"cli\":true}', '[\"Gmail\"]', ?)").run(STATE, JSON.stringify(service), Math.floor(Date.now() / 1000), hash);
  return w;
}

const back = (w: World) => call(w, "oauth_callback", { state: STATE, code: "c1", browser: BROWSER }, LINK);

export const scenarios: Scenario<World>[] = [
  {
    name: "a browser comes back twice with one code",
    world: begun,
    requests: { first: back, again: back },
    crashes: 1,
    loses: 1,
    after: async (w, results) => {
      clock.jump(601_000);
      results.page = vault.sign_in_state.handler({ state: STATE }, { DB: (await import("./world.ts")).env(w).DB } as never, {} as never);
    },
    always: ({ world: w, results }) => {
      const item = w.sql.query("select oauth from items where name = 'Google'").get() as { oauth: string } | null;
      const signed = item !== null && JSON.parse(item.oauth).sign_in === STATE;
      const ended = (w.sql.query("select ended from sign_ins where state = ?").get(STATE) as { ended: string | null }).ended;
      if (w.spent.size > 1) return "the code was sent twice";
      if (ended === "failed" && signed) return "it says it failed, but its item was signed in with its tokens";
      if (ended === "ok" && !signed) return "it says ok, but its item wasn't signed in";
      if (signed && results.page?.status !== "ok") return `its item was signed in, but its page says ${results.page?.status}`;
      return null;
    },
  },
];
