// Google Account: what the Google apps (Gmail, Google Chat, Google Calendar, Drive, Docs, Sheets, Slides) share, their
// person's Google accounts and Google's sign-in. Each Google account is one item of its person's Vault, "Google
// <address>", which this app signs in (with what every Google app asks of Google, `scopes`) and makes calls with, so
// neither this app nor a Google app is ever handed a token. Signing out is deleting the item, which soft delete does.
import { defineApp, mutation, onHook, query, RefusedError, StatusError, type CallContext, type Env, type JsonObject } from "one";

// Google's OAuth: https://developers.google.com/identity/protocols/oauth2/web-server. Every API host a Google app calls
// is the account's, since one account's tokens serve every app signed in to it.
const SERVICE = {
  name: "Google",
  authorize: "https://accounts.google.com/o/oauth2/v2/auth",
  token: "https://oauth2.googleapis.com/token",
  hosts: [
    "gmail.googleapis.com",
    "chat.googleapis.com",
    "workspaceevents.googleapis.com",
    "www.googleapis.com",
    "docs.googleapis.com",
    "sheets.googleapis.com",
    "slides.googleapis.com",
    "openidconnect.googleapis.com",
  ],
  client: "Google client",
};
const USERINFO = "https://openidconnect.googleapis.com/v1/userinfo";
const PREFIX = "Google ";
const BEARER = { authorization: "Bearer {{access_token}}" };

export const app = defineApp({
  name: "google-account",
  title: "Google Account",
  subtitle: "Sign in to Google once",
  about: "Signs your Google accounts in to Gmail, Google Chat, Google Calendar, Google Drive, Google Docs, Google Sheets and Google Slides, and out again. Each account you add is yours alone.",
  category: "Connectors",
  icon: "icon.png",
  requires: { vault: "to keep your Google sign-ins" },
  // The network's own Google client (a Desktop client of the network's Google Cloud project), which its owners put in every
  // server's environment. Its secret goes only to the Vault's code (`oauth_client`), whose edge sends it to Google's token
  // address with a sign-in's code or refresh token, and nowhere else.
  environment: {
    GOOGLE_ACCOUNT_CLIENT_ID: "to sign Google accounts in with the network's Google client",
    GOOGLE_ACCOUNT_CLIENT_SECRET: "to sign Google accounts in with the network's Google client",
  },
  hooks: [
    {
      name: "scopes",
      kind: "collect",
      description:
        "What a Google app asks of Google. It's about nothing. A Google app answers with its list of Google's scopes, which a Google account is signed in with.",
    },
  ],
});

const string = (description: string) => ({ type: "string", description }) as const;
const account = string("Which account: its address, or a part of it only it has. The first if left out");
/** What a Google app's code gives as it has it: an input that's null is left out. */
const nullable = <S extends { readonly type: string }>(schema: S) => ({ ...schema, type: [schema.type, "null"] }) as const;

type Dependencies = Env<"APPS" | "FETCH" | "HOOKS">;
type Item = { name: string; sign_in: string | null; hosts: string[] };

// A Google account is an item of the person's Vault, listed under Accounts, and added by signing in.
export const types = onHook({
  hook: "vault.types",
  handler: () => [{ name: "Google account", section: "Accounts", prefix: PREFIX, create: { tool: "sign_in" } }],
});

// An app that requires this one, opened by someone with no Google account yet, asks them to sign one in, as a phone asks
// for a permission the first time an app needs it.
export const permission = onHook({
  hook: "permission",
  handler: async (about: JsonObject, env: Env<"APPS">) =>
    (about.requires as string[]).includes("google-account") && (await emails(env)).length === 0 ? { tool: "sign_in", inputs: {} } : undefined,
});

// What the network's privacy page says of Google accounts, which Google's verification of the network's sign-in asks for
// at its address.
export const privacy = onHook({
  hook: "privacy.sections",
  handler: () => [
    {
      heading: "Google accounts",
      order: 4,
      text: `If you sign a Google account in to this network's Gmail, Google Chat, Google Calendar, Google Drive, Google Docs, Google Sheets or Google Slides:

- Your Google data is used only by those apps, to do what you, or an AI assistant you let act as you, ask of them, for you.
- It isn't sold, shared with anyone else or used for advertising.
- It isn't used to train AI models.
- No one reads it unless you ask them to, to keep the network secure, or where the law requires it.

The use of information received from Google APIs follows the [Google API Services User Data Policy](https://developers.google.com/terms/api-services-user-data-policy), including its Limited Use requirements.
`,
    },
    {
      heading: "Removing access and data",
      order: 5,
      text: `- To stop the network using a Google account, remove the account under Accounts in your Vault, or remove the network's access in [your Google Account](https://myaccount.google.com/connections).
- A removed account stays in Recently Deleted for 30 days, then it's deleted for good.
`,
    },
  ],
});

export const apps = query({
  description:
    "The Google apps you have (Gmail, Google Chat, Google Calendar, Drive, Docs, Sheets, Slides), each by the name its tools start with. Every one uses the accounts google-account_accounts lists.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      apps: {
        type: "array",
        items: {
          type: "object",
          properties: { name: string("The name its tools start with: gmail"), title: string("Its name, as a person reads it: Gmail") },
          required: ["name", "title"],
        },
      },
    },
    required: ["apps"],
  },
  async handler(_args, env: Env<"APPS">) {
    // A Google app is one that answers `scopes`, which is how it's signed in.
    const google = (await env.APPS.list()).filter((a) => a.hooks.includes("google-account.scopes"));
    return { apps: google.map((a) => ({ name: a.name, title: a.title })).sort((a, b) => a.title.localeCompare(b.title)) };
  },
});

export const accounts = mutation({
  description:
    "The Google accounts signed in, which every Google app you have uses, the default first: each with ok, and why when it's false (google-account_sign_in with that account fixes it). Every Google app's account input takes one of these.",
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: {
      accounts: {
        type: "array",
        items: {
          type: "object",
          properties: {
            account: string("Its address"),
            ok: { type: "boolean", description: "Whether the app can use it now" },
            why: string("Why it can't, and what fixes it, when ok is false"),
          },
          required: ["account", "ok"],
        },
      },
    },
    required: ["accounts"],
  },
  async handler(_args, env: Dependencies, ctx) {
    const listed = [];
    for (const email of await emails(env)) {
      const response = await env.FETCH(USERINFO, { vault: "google-account", account: email, headers: BEARER });
      if (response.status === 200) {
        await state(env, email, "ready");
        listed.push({ account: email, ok: true as const });
      } else {
        const failed = await failure(response);
        const why = await trouble(env, ctx, email, failed);
        await again(env, email, failed);
        listed.push({ account: email, ok: false as const, why });
      }
    }
    return { accounts: listed };
  },
});

// Signed in with what every Google app its person has asks of Google, so adding an account lets every one in at once.
export const sign_in = mutation({
  description:
    "Starts signing a Google account in, for every Google app you have, or with `account`, signing that one in again, and gives the url to open, where Google signs you in.",
  placement: "server",
  args: { type: "object", properties: { account: string("The account's address, to suggest it to Google") } },
  returns: {
    type: "object",
    properties: { url: string("Where its person signs in"), then: string("What happens next") },
    required: ["url", "then"],
  },
  async handler(args, env: Env<"APPS" | "HOOKS">) {
    const parts = await env.HOOKS.collect<string[]>("google-account.scopes", {});
    const scopes = [...new Set(Object.values(parts).flat())];
    // The apps it's for, as people know them, which the page Google sends them back to names.
    const titles = new Map((await env.APPS.list()).map((a) => [a.name, a.title]));
    const apps = Object.keys(parts)
      .map((name) => titles.get(name))
      .filter((title): title is string => title !== undefined)
      .sort();
    const params: Record<string, string> = { access_type: "offline", prompt: "consent", include_granted_scopes: "true" };
    if (args.account) params.login_hint = args.account;
    const service = { ...SERVICE, scopes: [...new Set(["openid", "email", ...scopes])], params };
    const { url } = await env.APPS.call<{ url: string }>("vault", "sign_in", { service, item: `${PREFIX}{{email}}`, apps });
    return {
      url,
      then: "They open url in their browser and sign in, and Google sends them back to the network's address, which finishes it. The account is then in their Vault, under Accounts.",
    };
  },
});

// The network's Google client, which the Vault's edge makes a sign-in's token requests with, as it alone opens the tokens
// they give.
export const oauth_client = query({
  description:
    "The Vault's own, which only it calls, for a sign-in of its person's with no Google client of theirs: the network's Google client and its sign-in page, which the Vault's edge makes token requests with",
  placement: "server",
  noStore: true,
  args: { type: "object", properties: {} },
  returns: {
    type: "object",
    properties: { client_id: string("The client's id"), client_secret: string("The client's secret"), authorize: string("Google's sign-in page") },
    required: ["client_id", "client_secret", "authorize"],
  },
  handler(_args, env: Env<"ENVIRONMENT">, ctx) {
    if (ctx.caller.kind === "link" || ctx.caller.app !== "vault") throw new RefusedError("Only the Vault calls google-account_oauth_client, for a sign-in of its person's.");
    return {
      client_id: env.ENVIRONMENT.get("GOOGLE_ACCOUNT_CLIENT_ID"),
      client_secret: env.ENVIRONMENT.get("GOOGLE_ACCOUNT_CLIENT_SECRET"),
      authorize: SERVICE.authorize,
    };
  },
});

export const request = mutation({
  description:
    "For a Google app's code: calls a Google API as one of the accounts signed in for the app that calls this,\nand gives its status, headers and body, decoded where it's JSON. An answer that isn't a success raises,\nsaying what went wrong for whoever reads it. An input that's null is left out.\n",
  args: {
    type: "object",
    properties: {
      account: nullable(account),
      method: nullable(string("GET if left out")),
      url: string("The API's address"),
      query: nullable({ type: "object", description: 'The query, by name: a list is given once for each, and null or "" not at all' }),
      json: { description: "The body, as JSON" },
      body: nullable(string("Or the body as text, with type. Neither may say {{...}}: base64 it")),
      type: nullable(string("The body's MIME type")),
      headers: nullable({ type: "object", additionalProperties: { type: "string" }, description: "More headers" }),
      missing: nullable(string("What to say when what the URL names isn't there, or the account can't open it")),
      hint: nullable(string("What to add to what Google says about an input it can't take")),
    },
    required: ["url"],
  },
  returns: {
    type: "object",
    properties: {
      status: { type: "integer" },
      headers: { type: "object", additionalProperties: { type: "string" } },
      body: { description: "The body: JSON decoded, other text as it is, or null for none" },
    },
    required: ["status", "headers", "body"],
  },
  async handler(args, env: Dependencies, ctx) {
    if (ctx.caller.kind === "link" || ctx.caller.app === undefined) throw new RefusedError("google-account_request is for the Google apps' code. Each has its own tools.");
    const email = await pick(env, args.account);
    // The Vault fills {{<field>}} in wherever it's written in a body, so what a person or an agent wrote, as an email or a
    // cell, must never say one. In JSON a { inside a string can be written as {, and a { that starts an object is
    // never followed by another.
    let body: string | undefined;
    let type = args.type ?? undefined;
    if (args.json !== undefined) {
      body = JSON.stringify(args.json).replace(/\{(?=\{)/g, "\\u007b");
      type = "application/json";
    } else if (args.body !== undefined && args.body !== null) {
      if (/\{\{[A-Za-z0-9_]+\}\}/.test(args.body)) throw new RefusedError("A body sent to Google can't say {{...}}: base64 it.");
      body = args.body;
    }
    const url = new URL(args.url);
    for (const [key, values] of Object.entries((args.query ?? {}) as Record<string, unknown>))
      for (const value of Array.isArray(values) ? values : [values]) if (value !== null && value !== undefined && value !== "") url.searchParams.append(key, String(value));
    await allowed(env, email, url);
    const response = await env.FETCH(url, {
      method: args.method ?? "GET",
      vault: "google-account",
      account: email,
      headers: { ...(type ? { "content-type": type } : {}), ...((args.headers ?? {}) as Record<string, string>), ...BEARER },
      body,
    });
    if (response.status < 200 || response.status > 299) {
      const failed = await failure(response);
      await again(env, email, failed);
      const said = await trouble(env, ctx, email, failed, { missing: args.missing ?? undefined, hint: args.hint ?? undefined });
      // HTTP's client errors say what was asked is wrong, or not allowed, or needs signing in again: nothing failed.
      if (response.status >= 400 && response.status <= 499 && response.status !== 408 && response.status !== 429) throw new RefusedError(said);
      throw new Error(said);
    }
    const text = await response.text();
    return { status: response.status, headers: Object.fromEntries(response.headers), body: decoded(text) };
  },
});

type Failure = { status: number; message: string | null };

async function failure(response: Response): Promise<Failure> {
  return { status: response.status, message: message(await response.text()) };
}

// Google's own words for what went wrong, from a JSON error body.
function message(body: string): string | null {
  try {
    const found = JSON.parse(body) as { error?: { message?: unknown } | string; error_description?: unknown };
    if (typeof found.error === "object" && typeof found.error?.message === "string") return found.error.message;
    if (typeof found.error_description === "string") return found.error_description;
    if (typeof found.error === "string") return found.error;
  } catch {}
  return null;
}

const decoded = (text: string): unknown => {
  if (text === "") return null;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
};

// What went wrong with a call, said for whoever's reading.
async function trouble(env: Env<"APPS">, ctx: CallContext, email: string, { status, message: said }: Failure, hints: { missing?: string; hint?: string } = {}): Promise<string> {
  const title = await titleOf(env, ctx);
  const text = said ?? `${status}`;
  const trimmed = text.replace(/\.$/, "");
  const caller = ctx.caller.kind !== "link" && ctx.caller.app !== undefined;
  if (status === 401 || (status === 403 && /insufficient|scope/i.test(text)))
    return `${email} needs signing in again${caller ? `, to let ${title} in` : ""}: google-account_sign_in with account ${email}.`;
  // Gmail answers an id that was made up with 400 "Invalid id value", and Calendar a deleted event with 410.
  if (hints.missing && (status === 404 || status === 410 || /invalid id value/i.test(text))) return hints.missing;
  if (hints.missing && status === 403)
    return `${email} can't open it (${trimmed}): use the account it's shared with (google-account_accounts lists them), or ask its owner to share it.`;
  if (hints.hint && status === 400) return `${title}: ${trimmed}: ${hints.hint}`;
  return `${title}: ${text}`;
}

// What a person calls the app that called, or Google when a person asked.
async function titleOf(env: Env<"APPS">, ctx: CallContext): Promise<string> {
  if (ctx.caller.kind === "link" || ctx.caller.app === undefined) return "Google";
  const name = ctx.caller.app;
  return (await env.APPS.list()).find((a) => a.name === name)?.title ?? name;
}

// The Vault's items switched on for this app.
async function items(env: Env<"APPS">): Promise<Item[]> {
  return (await env.APPS.call<{ items: Item[] }>("vault", "items", {})).items;
}

// The addresses of the Google accounts signed in, by address.
async function emails(env: Env<"APPS">): Promise<string[]> {
  return (await items(env)).filter((i) => i.name.startsWith(PREFIX) && i.sign_in === "Google").map((i) => i.name.slice(PREFIX.length));
}

// The address of the account a call names, as `accounts` lists them: the whole address, or a part only it has. The first
// when it names none.
async function pick(env: Env<"APPS">, name: string | null | undefined): Promise<string> {
  const all = await emails(env);
  if (all.length === 0)
    throw new StatusError({ code: "failed_precondition", reason: "GOOGLE_ACCOUNT_NOT_SIGNED_IN", message: "Sign in to a Google account first: google-account_sign_in gives the link." });
  if (!name) return all[0]!;
  const wanted = name.toLowerCase();
  const whole = all.find((e) => e.toLowerCase() === wanted);
  const part = all.filter((e) => e.toLowerCase().includes(wanted));
  if (whole ?? part.length === 1) return whole ?? part[0]!;
  throw new RefusedError(`No one account matches "${name}". They are: ${all.join(", ")}.`);
}

// An account is sent only to the Google hosts it was signed in with (`SERVICE`), which signing in again adds to as it adds
// what the Google apps deployed since ask (`scopes`). So an account signed in before an app was deployed is its person's to
// sign in again, which is said here rather than as the Vault's refusal.
async function allowed(env: Env<"APPS">, email: string, url: URL): Promise<void> {
  const kept = (await items(env)).find((i) => i.name === PREFIX + email);
  if (SERVICE.hosts.includes(url.host) && !kept?.hosts.includes(url.host)) {
    await state(env, email, "needs_action", "Sign in again", signIn(email));
    throw new RefusedError(
      `${email} isn't signed in for ${url.host} yet, which a Google app deployed since needs: google-account_sign_in with account ${email} gives the link to sign in again.`,
    );
  }
}

// A Google account that Google says needs signing in again, or more allowed of it, is its person's to act on, in the
// Vault: with Sign In, which signs it in again for every Google app they have. They aren't notified: the call that found
// it says so to whoever made it, and the Vault shows the dot.
async function again(env: Env<"APPS">, email: string, { status, message: said }: Failure): Promise<void> {
  if (status === 401 || (status === 403 && /insufficient|scope/i.test(said ?? ""))) await state(env, email, "needs_action", "Sign in again", signIn(email));
}

async function state(env: Env<"APPS">, email: string, to: "ready" | "needs_action", said?: string, action?: JsonObject): Promise<void> {
  await env.APPS.call("vault", "state", { item: PREFIX + email, state: to, ...(said ? { message: said } : {}), ...(action ? { action } : {}) });
}

// What a person presses on the account in the Vault: the tool the Vault calls.
const signIn = (email: string): JsonObject => ({ label: "Sign In", tool: "sign_in", inputs: { account: email } });
