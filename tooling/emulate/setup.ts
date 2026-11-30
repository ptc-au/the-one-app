// Sets a local network up for its emulated Google (`start.ts`): its Google apps (Gmail, Calendar, Drive, Docs, Sheets, Slides, Chat) installed, `owner`, `alice` and `bob`
// signed in to their own Google account (owner@example.com, ...) as they would in a browser, and the Chat app set up with
// the Pub/Sub push pointed at the network, so Board Google Chat Sync can map a channel to the emulator's space
// `spaces/AAAAteam`. The emulators begin empty at each start, and their sign-ins are gone: a network this ran in
// (it leaves `<folder>/google`) runs it again as it starts.
//
//     bun setup.ts <folder> <one>
//     bun setup.ts <folder> <one> allow <user> <item> <app>
//
// `allow` alone does the one thing that the Vault leaves to a person's screen, to an item that's anyone's (an agent
// asks with `vault_request`, which the person answers on their device): switches the user's item on for an app.
//
// The Vault lets only a person's own screen switch an item on for an app, so that's done as a browser they signed in
// does (`one sign-in browser`, which a network being built answers): as the web client, the one a screen is.
const [folder, program] = process.argv.slice(2);
if (!folder || !program) throw new Error("bun setup.ts <folder> <one>");

const address = (await Bun.file(`${folder}/client/network`).json()).address;
const { rewrite, emulators } = await Bun.file(`${folder}/outside.json`).json();

// A tool as `one` calls it, as a user (and for a group or the network, with `subject`). → what it printed.
async function one(args: string[], as = "owner", subject?: string) {
  const run = Bun.spawn([program, ...args], {
    env: { ...process.env, ONE_HOME: `${folder}/client`, ONE_AS: as, ...(subject && { ONE_SUBJECT: subject }) },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([new Response(run.stdout).text(), new Response(run.stderr).text()]);
  if ((await run.exited) !== 0) throw new Error(`one ${args.join(" ")} (as ${as}): ${err || out}`);
  return out.trim().startsWith("{") ? JSON.parse(out) : out;
}

// A call as the web client of a browser signed in as `user`, which the Vault takes for the person's screen.
async function screen(user: string) {
  const state = await one(["sign-in", "browser"], user);
  const cookie = state.cookies.map((c: any) => `${c.name}=${c.value}`).join("; ");
  return async (name: string, args: object) => {
    const response = await fetch(address + "/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args, _meta: { "io.modelcontextprotocol/clientInfo": { name: "one-web" } } } }),
    });
    const { result, error } = await response.json();
    const message = error?.message ?? (result.isError ? result.content[0].text : undefined);
    if (message !== undefined) throw new Error(`${name}: ${message}`);
    return result.structuredContent;
  };
}

if (process.argv[4] === "allow") {
  const [, , , , , user, item, app] = process.argv;
  console.log(JSON.stringify(await (await screen(user))("vault_access", { item, who: app })));
  process.exit(0);
}

// Google's address as the network's server sends it: to its emulator. A browser's is sent the same way here.
const emulated = (link: string) => {
  const from = Object.keys(rewrite).filter((from) => link.startsWith(from)).sort((a, b) => b.length - a.length)[0];
  return from ? rewrite[from] + link.slice(from.length) : link;
};

// What a browser does in a sign-in: follows each redirect with each site's cookies, picks the account on Google's page,
// and lets the page the network answers with finish it, by asking its own address from the same browser.
async function signIn(user: string, call: Awaited<ReturnType<typeof screen>>) {
  await call("vault_access", { item: "Google client", who: "google-account" });
  const { url } = await call("google-account_sign_in", {});
  const jar = new Map<string, string[]>();
  const sent = (to: URL) => (jar.get(to.hostname) ?? []).join("; ");
  let next = url as string;
  for (let hops = 0; hops < 10; hops++) {
    const to = new URL(emulated(next));
    if (to.pathname === "/vault/callback") {
      const ended = await (await fetch(to, { method: "POST", headers: { "content-type": "application/json", cookie: sent(to) }, body: "{}" })).json();
      if (ended.status !== "ok") throw new Error(`${user}'s Google sign-in: ${JSON.stringify(ended)}`);
      return;
    }
    const response = await fetch(to, { redirect: "manual", headers: { cookie: sent(to) } });
    for (const set of response.headers.getSetCookie()) jar.set(to.hostname, [...(jar.get(to.hostname) ?? []), set.split(";")[0]]);
    if (response.status >= 300 && response.status < 400) {
      next = new URL(response.headers.get("location")!, to).toString();
      continue;
    }
    // Google's emulator asks which account: one form per account, each posting that account's address.
    const page = await response.text();
    const form = [...page.matchAll(/<form[^>]*action="([^"]+)"[^>]*>(.*?)<\/form>/gs)].find(([, , inputs]) => inputs.includes(`value="${user}@example.com"`));
    if (!form) throw new Error(`${user}'s Google sign-in: no ${user}@example.com on ${to}`);
    const fields = new URLSearchParams([...form[2].matchAll(/<input type="hidden" name="([^"]+)" value="([^"]*)"/g)].map(([, name, value]) => [name, value.replaceAll("&amp;", "&")]));
    const answer = await fetch(new URL(form[1], to), { method: "POST", redirect: "manual", headers: { "content-type": "application/x-www-form-urlencoded" }, body: fields });
    next = new URL(answer.headers.get("location")!, to).toString();
  }
  throw new Error(`${user}'s Google sign-in didn't come back to the network`);
}

// What's installed and kept in each Vault already, which a network started again has: asked once, side by side.
const users = ["owner", "alice", "bob"];
const [network, owner, ...vaults] = await Promise.all([
  one(["apps"], "owner", "network"),
  one(["apps"]),
  ...users.map((user) => one(["vault", "list"], user)),
]);
const kept = (user: string, item: string, fields: string[]) =>
  vaults[users.indexOf(user)].items.some((it: any) => it.name === item && fields.every((field) => it.fields.some((f: any) => f.name === field)));

// Installs the apps of this repo that aren't installed yet, side by side: for everyone in the network, or for owner.
async function install(apps: string[], subject?: string) {
  const { apps: installed } = subject ? network : owner;
  const whose = subject ? "network" : "users/owner";
  const missing = apps.filter((app) => !installed.some((it: any) => it.name === app && it.for === whose));
  await Promise.all(missing.map((app) => one(["install", "--app", `network/apps/${app}`], "owner", subject)));
}

// The Google apps, for everyone in the network, and for owner the ones that need their own Chat app, each after the
// apps it requires (`requires`).
await Promise.all([install(["google-account"], "network"), install(["board"])]);
await Promise.all([
  install(["gmail", "google-calendar", "google-drive", "google-docs", "google-sheets", "google-slides", "google-chat"], "network"),
  install(["google-chat-app"]),
]);
await install(["board-google-chat"]);

// The network's Google client is the emulator's, each user keeping it in their Vault, and the Chat app's service
// account, a key that only has to be one (any signature is let in), is owner's.
const signedIn = users.map(async (user) => {
  if (!kept(user, "Google client", ["client_id", "client_secret"])) {
    await one(["vault", "set", "--item", "Google client", "--field", "client_id", "--value", "emulated.apps.googleusercontent.com", "--secret", "false", "--hosts", "oauth2.googleapis.com"], user);
    await one(["vault", "set", "--item", "Google client", "--field", "client_secret", "--value", "GOCSPX-emulated"], user);
  }
  await signIn(user, await screen(user));
  console.log(`${user}@example.com is signed in to Google`);
});
const chat = (async () => {
  if (!kept("owner", "Google Chat App", ["service_account_json"])) {
    const key = await new Response(Bun.spawn(["openssl", "genrsa", "2048"], { stderr: "ignore" }).stdout).text();
    const account = JSON.stringify({ type: "service_account", client_email: "chat-app@emulated.iam.gserviceaccount.com", private_key: key });
    await one(["vault", "set", "--item", "Google Chat App", "--field", "service_account_json", "--value", account, "--hosts", "googleapis.com"]);
  }
  await (await screen("owner"))("vault_access", { item: "Google Chat App", who: "google-chat-app" });
  const topic = "projects/emulated/topics/chat";
  const { webhook_path } = await one(["google-chat-app", "configure", "--pubsub_topic", topic, "--display_name", "Network Chat"]);
  await fetch(`${emulators["google-chat"]}/_chat/push`, { method: "POST", body: JSON.stringify({ topic, url: address + webhook_path }) });
  console.log(`the Chat app is set up: Board Google Chat Sync maps a channel to spaces/AAAAteam`);
})();
await Promise.all([...signedIn, chat]);
// A start of this network sets Google up again (`tooling/network`): the emulators begin empty, with new ports.
await Bun.write(`${folder}/google`, "");
