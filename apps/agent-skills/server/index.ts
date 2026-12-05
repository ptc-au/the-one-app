// Agent Skills: builds the per-network skill folders written into each device's home folder (`~/.claude/skills`,
// `~/.agents/skills`), hashing them so devices polling with `have` receive updates only when skills change.
import { defineApp, query, RefusedError, type Env } from "one";
import { parse as parseYaml } from "yaml";

export const app = defineApp({
  name: "agent-skills",
  title: "Agent Skills",
  subtitle: "Your AI's skills, on every device",
  about:
    "Gives the AI tools on your devices, like Claude Code and Codex, what they need to use your apps here, even when they aren't connected. It keeps them up to date as your apps change.",
  category: "AI",
  icon: "icon.svg",
});

const kebab = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
const skillPath = (uri: string) => uri.replace(/^skill:\/\//, "").replace(/\/SKILL\.md$/, "");

function renameFrontmatter(files: Record<string, string>, folder: string): Record<string, string> {
  if (typeof files["SKILL.md"] !== "string") return files;
  return {
    ...files,
    "SKILL.md": files["SKILL.md"].replace(/^(---\r?\n(?:.*\r?\n)*?)name:[^\r\n]*/, `$1name: ${folder}`),
  };
}

function frontmatterDescription(text: string): string {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(text);
  if (!match) return "";
  try {
    const parsed = parseYaml(match[1]!);
    return typeof parsed?.description === "string" ? parsed.description : "";
  } catch {
    return "";
  }
}

function rootSkill(host: string, name: string, skills: Record<string, Record<string, string>>): Record<string, string> {
  const listed = Object.entries(skills)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .flatMap(([folder, files]) =>
      typeof files["SKILL.md"] === "string" ? [`- \`${folder}\`: ${frontmatterDescription(files["SKILL.md"])}`] : [],
    );
  const desc = JSON.stringify(
    `Read before using the network of the One App at ${host}, by its MCP tools (<app>_<tool>) or the \`one\` command, and whenever the user mentions the One App or wants something done with what they keep there: their email, messages, calendar, files, devices, keys and more. It lists a skill for each of its apps.`,
  );
  return {
    "SKILL.md": [
      "---",
      `name: ${name}`,
      `description: ${desc}`,
      "---",
      "",
      `# ${host}`,
      "",
      "This is a network of the One App: what one user, family or workplace keeps and makes, which you use as whoever you",
      "act for. Its tools are its apps', each the MCP tool `<app>_<tool>` and the command `one <app> <tool>`",
      "(`--help` says what it takes), and One Core's own, which add and remove apps, servers and services.",
      "",
      "Read an app's skill before using its tools. Each is a skill here:",
      "",
      ...listed,
      "",
    ].join("\n"),
  };
}

async function hashSkills(skills: Record<string, Record<string, string>>): Promise<string> {
  const canonical = Object.keys(skills)
    .sort()
    .map((folder) => [
      folder,
      Object.keys(skills[folder]!)
        .sort()
        .map((file) => [file, skills[folder]![file]]),
    ]);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(canonical)));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

export const files = query({
  background: true,
  description:
    "The skills each device writes where its agent tools read them: each skill's folder, named for the network and the app, with its files. A device reads them again as the network says they changed. `have`, the `hash` of what a device has, is answered only what's changed, as devices that asked every minute did.",
  args: {
    type: "object",
    properties: { have: { type: "string", description: "the hash of the skills the device has" } },
  },
  returns: {
    type: "object",
    required: ["hash"],
    properties: {
      hash: { type: "string" },
      marker: { type: "string", description: "What each folder's `.agent-skills` file says, which marks it as written by this" },
      skills: {
        type: "object",
        additionalProperties: { type: "object", additionalProperties: { type: "string" } },
        description: "Each folder's files' text by their paths. Absent where `have` is the hash",
      },
    },
  },
  async handler(args, env: Env<"APPS" | "NETWORK">) {
    if (!env.NETWORK.address) throw new RefusedError("this network has no address, which its skills are named by");
    const host = new URL(env.NETWORK.address).hostname;
    const netName = kebab(host);

    const listed = await env.APPS.skills();
    const paths = listed.map((s) => skillPath(s.uri));
    const folders: Record<string, Record<string, string>> = {};

    for (const skill of listed) {
      const p = skillPath(skill.uri);
      const top = paths
        .filter((cand) => cand === p || p.startsWith(`${cand}/skills/`))
        .reduce((shortest, cand) => (cand.length < shortest.length ? cand : shortest), p);
      const folder = `${netName}-${kebab(top.split("/")[0]!)}`;
      const prefix = `skill://${top}/`;

      for (const res of skill.resources) {
        const text = await env.APPS.readSkill(res.uri);
        if (typeof text !== "string") continue;
        const rel = res.uri.startsWith(prefix) ? res.uri.slice(prefix.length) : res.uri;
        (folders[folder] ??= {})[rel] = text;
      }
    }

    const skills: Record<string, Record<string, string>> = {};
    for (const [folder, map] of Object.entries(folders)) skills[folder] = renameFrontmatter(map, folder);
    skills[netName] = rootSkill(host, netName, skills);

    const hash = await hashSkills(skills);
    if (args.have === hash) return { hash };
    return {
      hash,
      marker: `Agent Skills writes this skill for ${host}, from what its app says, and keeps it current. Delete this file to take the folder over.\n`,
      skills,
    };
  },
});
