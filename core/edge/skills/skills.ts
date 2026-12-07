// Skills: text for agents on when and how to use an app's tools, each a `SKILL.md` as Agent Skills has it
// (https://agentskills.io/specification), at `skill://<path>/<file>` (`serve/skills.rs`, which this answers the same as). Whoever
// asks sees One Core's own (`building-apps`, `adding-apps`, the UI library's `ui`, and Solid's and `design` beneath it) and
// each app's: its `SKILL.md`, and a folder of `skills/` each. An app's path is `<name it runs by>/<its own name>/…`, and a skill's
// name is its folder's. Pure: what it's given is the files of a folder (an app's source, which its deploy kept as a zip).
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { parse } from "yaml";

/** A skill found: its path, its folder's path under its source (`""` or `skills/<name>/`), its frontmatter, and its other
 * files, each with its digest and size. `files` holds every file's text it has, by its path from its source's root. */
export type Skill = {
  path: string;
  app: string | null;
  name: string;
  frontmatter: { name: string; description: string; metadata?: { title?: string } } & Record<string, unknown>;
  digest: string;
  size: number;
  at: string;
  /** Its other files, by their paths in its folder. */
  others: { file: string; digest: string; size: number }[];
};

/** A folder's files by their paths from it. */
export type Folder = Record<string, Uint8Array>;

const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const digest = (bytes: Uint8Array) => `sha256:${bytesToHex(sha256(bytes))}`;

/** A skill's frontmatter, or why its `SKILL.md` isn't one. */
export function read(name: string, markdown: string): Skill["frontmatter"] {
  const example = `---\nname: ${name}\ndescription: Read before ...\n---`;
  const rest = markdown.startsWith("---\n") ? markdown.slice(4) : undefined;
  const end = rest?.indexOf("\n---") ?? -1;
  if (rest === undefined || end < 0) {
    throw new Error(`SKILL.md doesn't start with its skill's name and when an agent should read it, between two lines of \`---\`.\n\n${example}`);
  }
  let frontmatter: Record<string, unknown>;
  try {
    frontmatter = parse(rest.slice(0, end)) ?? {};
  } catch (e) {
    throw new Error(`SKILL.md's first lines, between its two lines of \`---\`, aren't YAML: ${(e as Error).message}`);
  }
  const [named, description] = [frontmatter.name, frontmatter.description];
  if (typeof named !== "string" || typeof description !== "string") {
    const missing = ["name", "description"].filter((k) => frontmatter[k] === undefined);
    throw new Error(`SKILL.md's first lines, between its two lines of \`---\`, lack ${missing.join(" and ")}.\n\n${example}`);
  }
  if (named !== name) {
    throw new Error(`SKILL.md names its skill ${JSON.stringify(named)}. A skill is named as its folder is, the app's at its root: \`name: ${name}\`.`);
  }
  // Agent Skills names have no dots, but Solid's skills are named for its version (`solid-2.0`).
  if (!(name.split(/[-.]/).every((s) => /^[a-z0-9]+$/.test(s)) && name.length <= 64)) {
    throw new Error(`A skill's name is at most 64 lowercase letters, digits and single hyphens or dots, which ${name} isn't. An app by that name has no SKILL.md.`);
  }
  if (description.trim() === "" || [...description].length > 1024) {
    throw new Error("SKILL.md's `description` says when an agent should read it, in at most 1024 characters.");
  }
  return frontmatter as Skill["frontmatter"];
}

/** The skills in a folder's files: its root's, named `root`, and each folder of `skills/`, named for it. */
export function inFolder(folder: Folder, root: string, prefix: string, app: string | null): Skill[] {
  const files = Object.keys(folder).sort();
  const ats = [...new Set(files.flatMap((f) => (f.startsWith("skills/") && f.split("/").length > 2 ? [`skills/${f.split("/")[1]}/`] : [])))].sort();
  if (files.includes("SKILL.md")) ats.unshift("");
  const found: Skill[] = [];
  for (const at of ats) {
    const name = at === "" ? root : at.replace(/\/$/, "").split("/").pop()!;
    const bytes = folder[`${at}SKILL.md`];
    if (!bytes) continue;
    let frontmatter;
    try {
      frontmatter = read(name, text(bytes));
    } catch {
      continue;
    }
    // The app's own skill has no other files: what's beside it is its code. A skill of `skills/` has its folder's.
    const others = files
      .filter((f) => at !== "" && f.startsWith(at) && f !== `${at}SKILL.md`)
      .map((f) => ({ file: f.slice(at.length), digest: digest(folder[f]!), size: folder[f]!.length }));
    found.push({
      path: [prefix, ...at.split("/").filter((s) => s !== "")].join("/"),
      app,
      name,
      frontmatter,
      digest: digest(bytes),
      size: bytes.length,
      at,
      others,
    });
  }
  return found;
}

/** A skill's file, by its path in its folder (`SKILL.md` too), from the folder it was found in, or undefined. */
export function file(skill: Skill, folder: Folder, name: string): string | undefined {
  if (name !== "SKILL.md" && !skill.others.some((o) => o.file === name)) return undefined;
  const bytes = folder[`${skill.at}${name}`];
  return bytes && text(bytes);
}

/** `skills`: the skills there are, or one app's, or one skill's file, among `found` (each with its folder). Gives its answer
 * or throws why it can't. */
export function run(inputs: { app?: string; name?: string; file?: string }, found: { skill: Skill; folder: Folder }[]): { skills: unknown[] } | { text: string } {
  const { app, name, file: wanted } = inputs;
  const listed = found.filter((f) => app === undefined || f.skill.app === app);
  const named = listed.filter((f) => name === undefined || f.skill.name === name);
  if (name === undefined) {
    if (wanted !== undefined) throw new Error('file is one of a skill\'s files, so it needs the skill\'s name: { name: "building-apps", file: "..." }.');
    if (named.length === 0) throw new Error(`${app ?? ""} has no skills here. skills {} lists every one.`);
    return {
      skills: named.map(({ skill: s }) => ({
        ...(s.app === null ? {} : { app: s.app }),
        name: s.frontmatter.name,
        description: s.frontmatter.description,
        ...(s.others.length === 0 ? {} : { files: s.others.map((o) => o.file) }),
      })),
    };
  }
  if (named.length === 0) throw new Error(`There's no skill ${name}${app === undefined ? "" : ` in ${app}`}. skills {} lists every one.`);
  if (named.length > 1) {
    throw new Error(`Several apps have a skill ${name}: say which, as app, one of ${named.flatMap((f) => (f.skill.app === null ? [] : [f.skill.app])).join(", ")}.`);
  }
  const { skill, folder } = named[0]!;
  const asked = wanted ?? "SKILL.md";
  const content = file(skill, folder, asked);
  if (content === undefined) throw new Error(`${skill.name} has no file ${asked}. Its files: ${skill.others.map((o) => o.file).join(", ")}`);
  return { text: content };
}

/** A host's name as a skill folder's, lowercase words joined by one hyphen. */
export function kebab(value: string): string {
  let out = "";
  let dash = false;
  for (const ch of value) {
    if (/^[A-Za-z0-9]$/.test(ch)) {
      if (dash && out !== "") out += "-";
      out += ch.toLowerCase();
      dash = false;
    } else dash = true;
  }
  return out;
}

/** A skill's text with its frontmatter's name set to `folder`. */
export function renameFrontmatter(markdown: string, folder: string): string {
  const prefix = markdown.startsWith("---\n") ? "---\n" : markdown.startsWith("---\r\n") ? "---\r\n" : undefined;
  if (prefix === undefined) return markdown;
  const rest = markdown.slice(prefix.length);
  let out = prefix;
  let replaced = false;
  let pos = 0;
  for (const line of rest.match(/[^\n]*\n|[^\n]+/g) ?? []) {
    const trimmed = line.replace(/[\r\n]+$/, "");
    if (!replaced && trimmed === "---") return out + rest.slice(pos);
    if (!replaced && trimmed.startsWith("name:")) {
      out += `name: ${folder}${line.slice(trimmed.length)}`;
      replaced = true;
    } else out += line;
    pos += line.length;
  }
  return out;
}

/** The network's root index skill, a folder's files. */
function rootSkill(host: string, name: string, skills: Record<string, Record<string, string>>, descriptions: Record<string, string>): Record<string, string> {
  const description = JSON.stringify(
    `Read before using the network of the One App at ${host}, by its MCP tools (<app>_<tool>) or the \`one\` command, and whenever the user mentions the One App or wants something done with what they keep there: their email, messages, calendar, files, devices, keys and more. It lists a skill for each of its apps.`,
  );
  const lines = [
    "---",
    `name: ${name}`,
    `description: ${description}`,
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
  ];
  for (const folder of Object.keys(skills).sort()) {
    if ("SKILL.md" in skills[folder]!) lines.push(`- \`${folder}\`: ${descriptions[folder] ?? ""}`);
  }
  lines.push("");
  return { "SKILL.md": lines.join("\n") };
}

/** This network's skills as a skill set for devices (`agent_files`): each app's skill and One Core's own, named
 * `<network>-<app>`, plus a root index skill named `<network>`. Null where the network's address has no host. */
export function networkSkills(address: string | undefined, found: { skill: Skill; folder: Folder }[]) {
  let host: string | undefined;
  try {
    host = address === undefined ? undefined : new URL(address).hostname || undefined;
  } catch {
    host = undefined;
  }
  const network = host === undefined ? "" : kebab(host);
  if (host === undefined || network === "") return null;
  const folders: Record<string, Record<string, string>> = {};
  const descriptions: Record<string, string> = {};
  for (const { skill, folder } of found) {
    const top = skill.app ?? skill.path.split("/")[0] ?? skill.name;
    const into = `${network}-${kebab(top)}`;
    const own = (folders[into] ??= {});
    const markdown = file(skill, folder, "SKILL.md");
    if (markdown !== undefined) {
      own[`${skill.at}SKILL.md`] = markdown;
      if (skill.at === "") descriptions[into] = skill.frontmatter.description ?? "";
    }
    for (const { file: name } of skill.others) {
      const content = file(skill, folder, name);
      if (content !== undefined) own[`${skill.at}${name}`] = content;
    }
  }
  for (const [into, files] of Object.entries(folders)) if (files["SKILL.md"] !== undefined) files["SKILL.md"] = renameFrontmatter(files["SKILL.md"], into);
  folders[network] = rootSkill(host, network, folders, descriptions);
  return {
    mark: ".agent-skills",
    marker: `Agent Skills writes this skill for ${host}, from what its app says, and keeps it current. Delete this file to take the folder over.\n`,
    match: "exact",
    roots: ["claude", "agents"],
    skills: Object.fromEntries(Object.entries(folders).sort(([a], [b]) => (a < b ? -1 : 1))),
  };
}
