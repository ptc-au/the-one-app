// A sign-in's browser coming back twice with one code, in every interleaving: `bun tooling/explore/explore.ts apps/vault/v8/checks/callback.ts`.
//
// The service sends its person's browser back to the Vault's callback (`oauth_callback`, on the runtime,
// `world.ts`), and it comes back twice with the same code, as a reload or a back button does, with a call stopping at
// any step and the network losing the request to the service's token address, or its answer. The service gives
// tokens for a code once (RFC 6749 4.1.2). After each interleaving: the code was sent once at most; a sign-in that
// ended says how it did, never `failed` where its item was signed in with the code's tokens nor `ok` where it wasn't;
// and its page, asked once the sign-in has waited too long, says `ok` wherever its item was signed in.
import { clock, type Scenario } from "../../../../tooling/explore/explore.ts";
import { ALICE, rt, world, type World } from "./world.ts";

const STATE = `${btoa(ALICE).replaceAll("=", "")}.state`;
const BROWSER = "b".repeat(32);
const linkHash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${ALICE}/${STATE}`)))].map((b) => b.toString(16).padStart(2, "0")).join("");
const LINK = { subject: ALICE, caller: { kind: "link", link: `${ALICE}/links/${linkHash}` } };

async function begun(): Promise<World> {
  const w = await world();
  const hash = [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(BROWSER)))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const service = { name: "Google", authorize: "https://accounts.google.com/o/oauth2/v2/auth", token: "https://oauth2.googleapis.com/token", scopes: [], hosts: ["gmail.googleapis.com"], client: "Google client", params: {} };
  await rt.sql(ALICE, "insert into sign_ins (state, verifier, service, app, item, at, began, apps, browser) values (?, 'v', ?, 'gmail', 'Google', ?, '{\"cli\":true}', '[\"Gmail\"]', ?)", STATE, JSON.stringify(service), Math.floor(Date.now() / 1000), hash);
  return w;
}

const back = () => rt.call("oauth_callback", { state: STATE, code: "c1", browser: BROWSER }, LINK);

export const scenarios: Scenario<World>[] = [
  {
    name: "a browser comes back twice with one code",
    world: begun,
    requests: { first: back, again: back },
    crashes: 1,
    loses: 1,
    after: async (_, results) => {
      clock.jump(601_000);
      results.page = await rt.call("sign_in_state", { state: STATE }, LINK);
      results.item = (await rt.sql<{ oauth: string }>(ALICE, "select oauth from items where name = 'Google'"))[0] ?? null;
      results.ended = (await rt.sql<{ ended: string | null }>(ALICE, "select ended from sign_ins where state = ?", STATE))[0].ended;
    },
    always: ({ world: w, results }) => {
      const { item, ended } = results;
      const signed = item !== null && JSON.parse(item.oauth).sign_in === STATE;
      if (w.spent.size > 1) return "the code was sent twice";
      if (ended === "failed" && signed) return "it says it failed, but its item was signed in with its tokens";
      if (ended === "ok" && !signed) return "it says ok, but its item wasn't signed in";
      if (signed && results.page?.status !== "ok") return `its item was signed in, but its page says ${results.page?.status}`;
      return null;
    },
  },
];
