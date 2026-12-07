// One Core's own tools, answered by the edge where they can be (all-Workers step 5): `search`, `skills`, `call`, `execute` and `apps`, which
// ask only what the edge knows (which apps there are, what they say, who sees them). The others are a server's (`front.ts`).
import { durable } from "../durable.ts";
import CORE_TOOLS from "../../runtime/src/serve/tools.json";
import { searchOf, skillsOf } from "../deploy/service.ts";
import { deployTool, updateTool } from "../deploy/authorize.ts";
import { path } from "../search/search.ts";
import type { Built } from "../deploy/deploy.ts";
import type { Input, Principal } from "./front.ts";
import { execute, texts, value } from "./codemode.ts";
import * as mcp from "./shape.ts";

type Json = any;

/** The tools of One Core's own that run as a task. */
const OWN = ["execute", "deploy", "apps_update", "update"];

/** What a tool of One Core's is given of the call it's part of. */
export type Context = {
  input: Input;
  who: Principal;
  link: boolean;
  /** The tools whoever asks has, as `tools/list` lists them for a client of `mode`. */
  tools(mode: string | undefined): Promise<Json[]>;
  /** One call of a tool by its name, as whoever asked: its `tools/call` result. */
  call(name: string, args: Json): Promise<Json>;
  /** The apps that run for whoever asks, each with whose it runs as. */
  seen(): Promise<Built[]>;
};

/** The tools of One Core's own the edge answers. */
const PORTED = ["search", "skills", "call", "execute", "apps", "deploy", "apps_update"];
export const ported = (name: string) => PORTED.includes(name);

const refused = (why: string) => mcp.failure(JSON.stringify({ name: "RefusedError", message: why }));

/** The tools a script has, and `search` finds among: all but those a device fills in with what only it holds, which a script here has none of. */
const scriptable = (tools: Json[]) =>
  tools.filter((t) => !Object.values<Json>(t.inputSchema?.properties ?? {}).some((p) => p?.format === "device" || p?.format === "device-name"));

/** Each tool a script reaches, by its path there, the full name of each. */
export function named(tools: Json[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const listed of tools) {
    const app: string | undefined = listed._meta?.app;
    const full: string = listed.name;
    const name = app && full.startsWith(`${app}_`) ? full.slice(app.length + 1) : full;
    const dotted = app ? `${app}.${name}` : name;
    out.set(path(dotted), full);
    out.set(dotted, full);
  }
  return out;
}

/** The answer to a call of the tool `name` of One Core's, or `null` where a server is to answer it. */
export async function core(env: Env, name: string, args: Json, ctx: Context): Promise<Json | null> {
  const tool = (CORE_TOOLS as Json[]).find((t) => t.name === name);
  const wrong = tool ? mcp.check(tool.inputSchema, args) : null;
  if (wrong) return mcp.invalid(wrong);
  switch (name) {
    case "search": {
      const tools = scriptable(await ctx.tools(undefined));
      const seen = await ctx.seen();
      const titles = Object.fromEntries(seen.flatMap((a) => (typeof a.described?.app.title === "string" ? [[a.name, a.described.app.title]] : [])));
      const text = await searchOf(env, { query: String(args.query ?? ""), limit: typeof args.limit === "number" ? args.limit : 8, mode: ctx.input.meta?.mode ?? "mcp", tools, apps: seen.map((a) => a.name), titles, tasks: OWN });
      return mcp.answered({ text });
    }
    case "skills": {
      const said = await skillsOf(env, { inputs: args, seen: (await ctx.seen()).map((a) => a.name) });
      return "refused" in said ? refused(String(said.refused)) : mcp.answered((said as { value: Json }).value);
    }
    case "call":
      return calls(args.calls, ctx);
    case "execute": {
      const tools = scriptable(await ctx.tools(undefined));
      const namespaces = await described(env, tools);
      const done = await execute(env, String(args.code ?? ""), tools, namespaces, ctx.call);
      return "ok" in done ? mcp.answered({ text: done.ok }) : refused(done.error);
    }
    case "apps":
      return mcp.answered(await listed(ctx, typeof args.name === "string" ? args.name : undefined));
    case "deploy":
      try {
        return mcp.answered(await deployTool(env, String(args.name ?? ""), args, { app: "deploy", subject: ctx.who.subject, actor: ctx.who.actor, caller: ctx.who.caller }));
      } catch (error) {
        return mcp.failure(error instanceof Error ? error.message : String(error));
      }
    case "apps_update":
      try {
        return mcp.answered(await updateTool(env, String(args.name ?? ""), { app: "deploy", subject: ctx.who.subject, actor: ctx.who.actor, caller: ctx.who.caller }));
      } catch (error) {
        return mcp.failure(error instanceof Error ? error.message : String(error));
      }
    default:
      return null;
  }
}

/** `call`: one call, or several at once, each by its path as `search` gives it, answered in order with `ok` and its value or its error. What isn't text of an answer, a picture, comes after as MCP's content. Fails with them all where every one failed. */
async function calls(given: Json, ctx: Context): Promise<Json> {
  const list: Json[] = Array.isArray(given) ? given : [given];
  const by = named(scriptable(await ctx.tools(undefined)));
  const answers = await Promise.all(
    list.map(async (request) => {
      const at = String(request?.path ?? "");
      const name = by.get(at);
      if (!name) return { at, error: `${at} isn't a tool's path. search gives each exactly, as tools.gmail.search.` } as const;
      const result = await ctx.call(name, request.input ?? {});
      return result.isError === true ? ({ at, error: texts(result.content) } as const) : ({ at, result } as const);
    }),
  );
  const made = answers.map((a) => ("result" in a ? { path: a.at, ok: true, value: value(a.result) } : { path: a.at, ok: false, error: a.error }));
  if (answers.every((a) => "error" in a)) return mcp.failure(JSON.stringify({ name: "Error", message: canonical({ calls: made }) }));
  const result = mcp.answered({ calls: made });
  for (const a of answers) if ("result" in a) for (const part of a.result.content.filter((p: Json) => p.type !== "text")) result.content.push(part);
  return result;
}

/** JSON with each object's keys in order (RFC 8785's, for what a script compares). */
function canonical(value: Json): string {
  const sorted = (v: Json): Json => (Array.isArray(v) ? v.map(sorted) : v && typeof v === "object" ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
  return JSON.stringify(sorted(value));
}

/** What each app in `tools` is for, as its skill says. */
async function described(env: Env, tools: Json[]): Promise<Record<string, string>> {
  const apps = [...new Set(tools.flatMap((t) => (t._meta?.app ? [t._meta.app as string] : [])))];
  const found = await Promise.all(apps.map(async (app) => [app, (await durable(env.DEPLOY, "network", (deploy) => deploy.skill(app)))?.description ?? ""] as const));
  return Object.fromEntries(found);
}

/** `apps`: the apps that run for whoever asks, by name, with their trust, where each came from and which others need them, directly or through another. */
async function listed(ctx: Context, name: string | undefined): Promise<Json> {
  const apps = await ctx.seen();
  const requires = (app: Built): Record<string, string> => (app.described?.app.requires as Record<string, string> | undefined) ?? {};
  const requiredBy = (of: string): string[] => {
    let [seen, names, found]: [string[], string[], string[]] = [[of], [of], []];
    for (;;) {
      const more = apps.filter((other) => !seen.includes(other.name) && names.some((n) => n in requires(other))).map((other) => other.name);
      if (more.length === 0) return found;
      seen = [...seen, ...more];
      found = [...found, ...more];
      names = more;
    }
  };
  const mine = ctx.who.subject?.startsWith("users/") || ctx.who.subject?.startsWith("groups/") ? ctx.who.subject : ctx.who.subject === "network" ? "network" : null;
  return {
    for: mine,
    apps: apps
      .filter((app) => name === undefined || name === app.name)
      .map((app) => ({
        name: app.name,
        for: app.owner,
        app: `${app.owner}/apps/${app.name}`,
        commit: app.from?.commit ?? null,
        trusted: app.trusted,
        requires: requires(app),
        platform: app.described ? { state: "runs", why: null } : { state: "broken", why: app.error },
        from: app.from,
        required_by: requiredBy(app.name),
      })),
  };
}
