// What the network's servers ask of the apps' deploys while they're still the front door (all-Workers step 5): `skills` and
// `search`, answered from the index of the apps the network has deployed (`deploy.ts`). A server has decided who sees which
// apps and tools, and says them.
import { durable } from "../durable.ts";
import * as search from "../search/search.ts";
import * as skills from "../skills/skills.ts";
import { CORE } from "../skills/core.ts";

/** A call of `skills`: its inputs, and the apps whoever asks sees. */
export type SkillsCall = { inputs: { app?: string; name?: string; file?: string }; seen: string[] };

/** A call of `search`: the tools whoever asks has as `tools/list` says them, the apps they see, each app's title (its
 * manifest's), and which of One Core's own tools run as tasks. */
export type SearchCall = { query: string; limit: number; mode: string; tools: search.Listed[]; apps: string[]; titles: Record<string, string>; tasks: string[] };

const stub = <R>(env: Env, call: (deploy: DurableObjectStub<import("./deploy.ts").Deploy>) => Promise<R>) => durable(env.DEPLOY, "network", call);

/** The answer to a call of `skills`, `{ value }` or `{ refused }`. */
export const skillsOf = (env: Env, call: SkillsCall) => stub(env, (deploy) => deploy.skills(call.inputs, call.seen));

/** What `agent_files` gives of this network's skills. */
export const agentSkillsOf = (env: Env, call: { address?: string; seen: string[] }) => stub(env, (deploy) => deploy.agentSkills(call.address, call.seen));

/** The answer to a call of `search`, its text. */
export async function searchOf(env: Env, call: SearchCall): Promise<string> {
  const apps = [...new Set(call.tools.flatMap((t) => (t._meta?.app ? [t._meta.app] : [])))];
  const found = new Map(await Promise.all(apps.map(async (app) => [app, await stub(env, (deploy) => deploy.skill(app))] as const)));
  const skill = (app: string): search.Skill | undefined => {
    const own = found.get(app);
    if (!own) return undefined;
    // An app's title is its manifest's; One Core's own subsystem skill says its own.
    const core = CORE[app] !== undefined && !call.titles[app];
    const title = core ? skills.read(app, own.text).metadata?.title ?? app : call.titles[app] ?? app;
    return { title, text: own.text, description: own.description };
  };
  return search.run(call.query, call.limit, call.mode, call.tools, call.apps, skill, (name) => call.tasks.includes(name));
}
