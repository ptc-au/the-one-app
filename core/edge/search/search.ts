// `search`, and the signatures `call` and `execute` write (`serve/search.rs`, which this answers the same as): the tools for a
// task among those whoever asks has, best first, each with the exact way to call it, what it does, whether it only reads and
// whether it runs as a task, then the skill of each app they're in. It ranks as the `search()` in a code mode script does
// (OpenCode's, `@opencode/codemode`, whose ranker isn't exported), over the same tools: BM25 over each tool's name, its
// app's name, its description, its inputs' names and what its app says it's for, with the same weights, words and stems.
// Pure: what it's given is the tools a person has (`listed`, as MCP's `tools/list` says them) and the skills of their apps.

/** About how much of an answer the matches may take, in characters, before their descriptions are cut short, and how much
 * their apps' skills may, best match's first, before the rest are only named. */
const MATCHES = 6_000;
const SKILLS = 8_000;
const WEIGHTS = { name: 3, namespace: 2, description: 1, namespaceDescription: 0.4, parameters: 0.3 } as const;
const FIELDS = Object.keys(WEIGHTS) as (keyof typeof WEIGHTS)[];
const K1 = 1.2;
const B = 0.75;
const BREVITY = 0.5;
const PREFIX = 0.3;

type Schema = any;

/** A tool as `tools/list` says it. */
export type Listed = {
  name: string;
  description?: string;
  inputSchema?: Schema;
  outputSchema?: Schema;
  annotations?: { readOnlyHint?: boolean };
  _meta?: { app?: string };
};

/** A tool as a script reaches it. */
export type Entry = {
  path: string;
  app: string | null;
  name: string;
  description: string;
  inputs: Schema;
  outputs: Schema;
  readOnly: boolean;
  task: boolean;
  fields: Record<keyof typeof WEIGHTS, string[]>;
  length: number;
};

/** An app's skill, as its `SKILL.md` and its frontmatter's description. */
export type Skill = { title: string; text: string; description: string };

const count = (text: string) => [...text].length;
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

const split = (text: string) =>
  text
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((s) => s !== "");

/** Plural endings only: settings is setting, statuses status, vms vm. */
function stem(word: string): string {
  const n = word.length;
  if (n > 4 && word.endsWith("ies")) return `${word.slice(0, -3)}y`;
  if (n > 4 && /(?:ss|sh|ch|x|z|us)es$/.test(word)) return word.slice(0, -2);
  if (n > 2 && word.endsWith("s") && !/(?:ss|us|is)$/.test(word)) return word.slice(0, -1);
  return word;
}

/** A text's words as OpenCode splits them: at case changes and anything but ASCII letters and digits, with each camelCase
 * word whole too, each without a plural's ending. */
const words = (text: string) =>
  split(text)
    .concat((text.match(/[A-Za-z0-9]*[a-z0-9][A-Z][A-Za-z0-9]*/g) ?? []).map((w) => w.toLowerCase()))
    .map(stem);

const propertyNames = (schema: Schema): string[] => Object.keys(schema?.properties ?? {});

const PLAIN = /^[A-Za-z_$][A-Za-z0-9_$]*$/;

/** A tool's path in a code mode script: `tools.gmail.search`, `tools["google-calendar"].events`, `tools.deploy`. */
export function path(dotted: string): string {
  let out = "tools";
  for (const segment of dotted.split(".")) out += PLAIN.test(segment) ? `.${segment}` : `[${JSON.stringify(segment)}]`;
  return out;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A JSON Schema as a TypeScript type, as a code mode signature shows it. */
export function ts(schema: Schema): string {
  const s = schema == null ? {} : schema;
  const [kind, properties] = [s.type, s.properties];
  if (Array.isArray(s.enum) && s.enum.length > 0) return s.enum.map((v: unknown) => JSON.stringify(v)).join(" | ");
  if (Array.isArray(kind) && kind.length > 0) return kind.map((t: string) => ts({ ...s, type: t })).join(" | ");
  if (kind == null && properties == null && Array.isArray(s.anyOf)) return s.anyOf.map(ts).join(" | ");
  switch (kind) {
    case "null": return "null";
    case "string": return "string";
    case "integer": case "number": return "number";
    case "boolean": return "boolean";
    case "array": {
      const item = ts(s.items);
      return item.includes(" ") ? `(${item})[]` : `${item}[]`;
    }
    case "object": return isObject(properties) ? object(s) : "object";
    case undefined: case null: return isObject(properties) ? object(s) : "unknown";
    default: return "unknown";
  }
}

/** The inputs a schema says, those it needs first (in the order `required` has them), then the others by name. */
function inputs(schema: Schema): [[string, Schema][], [string, Schema][]] {
  const required: string[] = (Array.isArray(schema?.required) ? schema.required : []).filter((r: unknown) => typeof r === "string");
  const properties: Record<string, Schema> = schema?.properties ?? {};
  const needed = required.filter((n) => n in properties).map((n): [string, Schema] => [n, properties[n]]);
  const optional = Object.entries(properties).filter(([n]) => !required.includes(n)).sort(([a], [b]) => compare(a, b));
  return [needed, optional];
}

function object(schema: Schema): string {
  const [needed, optional] = inputs(schema);
  const fields = [...needed.map(([n, i]) => `${n}: ${ts(i)}`), ...optional.map(([n, i]) => `${n}?: ${ts(i)}`)];
  return fields.length === 0 ? "{}" : `{ ${fields.join(", ")} }`;
}

/** A tool's inputs as the command line takes them, those it needs first. */
function flags(schema: Schema): string[] {
  const [needed, optional] = inputs(schema);
  return [
    ...needed.map(([n, i]) => `--${n} <${ts(i)}>`),
    ...optional.map(([n, i]) => (i?.type === "boolean" ? `[--${n}]` : `[--${n} <${ts(i)}>]`)),
  ];
}

/** A tool as `mode` (`code`, `cli`, or any other for MCP) calls it, with its inputs as TypeScript has them, and in a script
 * what it answers. */
export function call(entry: Entry, mode: string): string {
  const full = entry.app == null ? entry.name : `${entry.app}_${entry.name}`;
  if (mode === "cli") return [`one ${full.replace("_", " ")}`, ...flags(entry.inputs)].join(" ");
  return `${path(entry.path)}(${ts(entry.inputs)}): Promise<${ts(entry.outputs)}>`;
}

/** Descriptions that fit in `room` characters between them: as written when they do, else each cut to its first sentence,
 * else to an equal share of the room. */
function fit(described: string[], room: number): string[] {
  const total = (texts: string[]) => texts.reduce((sum, t) => sum + count(t), 0);
  if (total(described) <= room) return described;
  const first = described.map((t) => `${t.split(". ")[0]!.replace(/\.+$/, "")}.`);
  const share = Math.trunc(room / Math.max(first.length, 1));
  if (total(first) <= room) return first;
  return first.map((t) => (count(t) > share ? `${[...t].slice(0, Math.max(share - 3, 0)).join("").trimEnd()}...` : t));
}

/** Each tool as a script reaches it, by its path there, in order of it. `skill` is an app's own skill, or One Core's own
 * subsystem skill of that name, whose description says what its app is for; `task` says whether One Core's own tool runs as one. */
export function entries(tools: Listed[], skill: (app: string) => Skill | undefined, task: (name: string) => boolean): Entry[] {
  const out = tools.map((listed): Entry => {
    const app = listed._meta?.app ?? null;
    const full = listed.name ?? "";
    const name = app == null ? full : full.startsWith(`${app}_`) ? full.slice(app.length + 1) : full;
    const description = listed.description ?? "";
    const about = app == null ? undefined : skill(app)?.description;
    return {
      path: [...(app == null ? [] : [app]), name].join("."),
      app,
      name,
      description,
      inputs: listed.inputSchema,
      outputs: listed.outputSchema,
      readOnly: listed.annotations?.readOnlyHint === true,
      task: app == null && task(name),
      fields: {
        name: [name],
        namespace: app == null ? [] : [app],
        description: [description],
        namespaceDescription: about === undefined ? [] : [about],
        parameters: propertyNames(listed.inputSchema),
      },
      length: split(name).length,
    };
  });
  return out.sort((a, b) => compare(a.path, b.path));
}

/** The entries for `query`, best first: a query that's a tool's path is that tool alone. */
export function rank(query: string, list: Entry[]): Entry[] {
  const trimmed = query.trim();
  const wanted = trimmed.startsWith("tools.") ? trimmed.slice("tools.".length) : trimmed;
  if (wanted !== "") {
    const exact = list.find((e) => e.path === wanted || path(e.path) === trimmed);
    if (exact) return [exact];
  }
  return bm25(words(wanted), list);
}

/** What field-weighted BM25 ranks the entries by: each word's weight in each entry, rounded as OpenCode keeps it, in a
 * Float32Array, so scores, and so ties, are the same. */
function bm25(terms: string[], list: Entry[]): Entry[] {
  if (terms.length === 0) return [];
  const fields = list.map((e) => Object.fromEntries(FIELDS.map((f) => [f, e.fields[f].flatMap(words)])) as Record<keyof typeof WEIGHTS, string[]>);
  const average = Object.fromEntries(
    FIELDS.map((f) => {
      const total = fields.reduce((sum, w) => sum + w[f].length, 0);
      return [f, total === 0 ? 1 : total / list.length];
    }),
  ) as Record<keyof typeof WEIGHTS, number>;
  const postings = new Map<string, [number, number][]>();
  fields.forEach((entry, position) => {
    const weighted = new Map<string, number>();
    for (const f of FIELDS) {
      const weight = WEIGHTS[f] / (1 - B + (B * entry[f].length) / average[f]);
      for (const word of entry[f]) weighted.set(word, (weighted.get(word) ?? 0) + weight);
    }
    for (const [word, weight] of weighted) {
      const posting = postings.get(word) ?? [];
      posting.push([position, Math.fround(weight)]);
      postings.set(word, posting);
    }
  });
  const scores = new Map<number, number>();
  for (const term of terms) {
    const tries: [string, number][] = [[term, 1]];
    if (term.length >= 4) for (const word of postings.keys()) if (word !== term && word.startsWith(term)) tries.push([word, PREFIX]);
    // Each entry counts a query word once, through its best match.
    const best = new Map<number, number>();
    for (const [word, factor] of tries) {
      const posting = postings.get(word) ?? [];
      const idf = Math.log(1 + (list.length - posting.length + 0.5) / (posting.length + 0.5));
      for (const [position, weight] of posting) {
        const score = (factor * idf * weight * (K1 + 1)) / (weight + K1);
        if (score > (best.get(position) ?? 0)) best.set(position, score);
      }
    }
    for (const [position, score] of best) scores.set(position, (scores.get(position) ?? 0) + score);
  }
  return [...scores]
    .map(([p, s]): [number, Entry] => [s * (1 + BREVITY / Math.max(list[p]!.length, 1)), list[p]!])
    .sort(([l, a], [r, b]) => r - l || compare(a.path, b.path))
    .map(([, e]) => e);
}

/** The text after a skill's frontmatter. */
const body = (text: string) => (text.split("---").slice(2).join("---") || text).trim();

/**
 * The answer to `query`: at most `limit` of the tools `tools` lists, their calls written for `mode`, then the skill of
 * each app they're in. `apps` are the names of the apps whoever asks sees (what's tried again where nothing matches), and
 * `skill` an app's own, or a core subsystem's of that name (`encryption`, `vault`, `permissions`, `soft-delete`).
 */
export function run(
  query: string,
  limit: number,
  mode: string,
  tools: Listed[],
  apps: string[],
  skill: (app: string) => Skill | undefined,
  task: (name: string) => boolean,
): string {
  const all = entries(tools, skill, task);
  const matches = rank(query, all).slice(0, Math.max(limit, 1));
  if (matches.length === 0) {
    const make = mode === "cli"
      ? "If no app does it yet, make one: `one building-apps` says how."
      : 'If no app does it yet, make one: the skill building-apps says how, `skills { name: "building-apps" }`.';
    return `Nothing matches. Try other words, or an app's name: ${apps.join(", ")}. ${make}`;
  }
  const calls = matches.map((e) => call(e, mode));
  const room = MATCHES - calls.reduce((sum, c) => sum + count(c) + 4, 0);
  const described = fit(matches.map((e) => e.description.replace(/\s+/g, " ").trim()), room);
  const lines = matches.map((e, at) => `${calls[at]}\n  ${described[at]}${e.readOnly ? " It only reads." : ""}${e.task ? " It runs as a task." : ""}`);
  const shown = [...new Set(matches.flatMap((e) => (e.app == null ? [] : [e.app])))];
  // The skill of each app (or core subsystem) a match is in, as many as fit, and how to read the rest.
  const skills = shown.flatMap((name) => {
    const found = skill(name);
    return found ? [[name, `## ${found.title} (${name})\n\n${body(found.text)}`] as const] : [];
  });
  let used = 0;
  const rest: string[] = [];
  skills.forEach(([name, text], at) => {
    used += count(text);
    if (at === 0 || used <= SKILLS) lines.push(text);
    else rest.push(mode === "cli" ? `\`one ${name}\`` : `skills { app: "${name}", name: "${name}" }`);
  });
  if (rest.length > 0) lines.push(`The other apps' skills: ${rest.join(", ")}.`);
  return lines.join("\n\n");
}
