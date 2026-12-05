// Makes a corpus: a hand-written journey (what the app is for, in order, across users) and then calls made from each
// tool's inputSchema, as many of each as the tool is called on the real networks (`weights.json`: counts by tool,
// from their telemetry, which records the tool, who for and the outcome of a call but never its arguments).
// The same seed makes the same corpus.
import type { Corpus, Step } from "./steps.ts";

export const random = (seed: number) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

export class Builder {
  steps: Step[] = [];
  rnd: () => number;
  app: string;
  seed: number;
  constructor(app: string, seed: number) {
    this.app = app;
    this.seed = seed;
    this.rnd = random(seed);
  }
  // Adds a call and says which step it is, for a later call to use what it answered.
  add(as: string, tool: string, args: Record<string, unknown> = {}, subject?: string, until?: Step["until"], commit?: Step["commit"]) {
    this.steps.push({ as, ...(subject && { for: subject }), tool, args, ...(until && { until }), ...(commit && { commit }) });
    return this.steps.length - 1;
  }
  pick<T>(items: T[]): T {
    return items[Math.floor(this.rnd() * items.length)];
  }
  chance(p: number) {
    return this.rnd() < p;
  }
  int(low: number, high: number) {
    return low + Math.floor(this.rnd() * (high - low + 1));
  }
  corpus(): Corpus {
    return { app: this.app, seed: this.seed, steps: this.steps };
  }
}

// What a hint answers to leave an optional argument out.
export const skip = Symbol("skip");
export const from = (step: number, path = "structuredContent.id") => ({ $from: step, path });

const WORDS = ["alpha", "bravo", "charlie", "delta", "echo", "foxtrot", "golf", "hotel", "india", "juliet", "kilo", "lima", "mike", "november"];
export const sentence = (b: Builder, words = 4) => Array.from({ length: words }, () => b.pick(WORDS)).join(" ");

type Schema = { format?: string; type?: string | string[]; properties?: Record<string, Schema>; required?: string[]; items?: Schema; enum?: unknown[]; minimum?: number; maximum?: number };

// A value that fits a schema. `hint` gives what a property should be where it names something of the app's (an id of an
// earlier step, a channel), or undefined to make it from its type.
export function value(b: Builder, schema: Schema, name: string, hint: (name: string) => unknown, depth = 0): unknown {
  const given = hint(name);
  if (given !== undefined) return given;
  if (schema.enum) return b.pick(schema.enum);
  const type = (Array.isArray(schema.type) ? schema.type.find((kind) => kind !== "null") : schema.type) ?? "string";
  if (type === "boolean") return b.chance(0.5);
  if (type === "integer" || type === "number") return b.int(schema.minimum ?? 0, Math.min(schema.maximum ?? 1000, 1000));
  if (type === "array") return depth > 2 ? [] : Array.from({ length: b.int(0, 2) }, () => (schema.items ? value(b, schema.items, name, hint, depth + 1) : sentence(b, 1)));
  if (type === "object") {
    if (!schema.properties || depth > 2) return {};
    return Object.fromEntries(Object.entries(schema.properties).filter(([key]) => schema.required?.includes(key) || b.chance(0.5)).map(([key, inside]) => [key, value(b, inside, key, hint, depth + 1)]));
  }
  if (schema.format === "date") return `2026-11-${String(b.int(1, 28)).padStart(2, "0")}`;
  return sentence(b);
}

// How many of each tool to make: its share of `total` by its weight, and at least `least` so every tool is tried.
export function shares(weights: Record<string, number>, tools: string[], total: number, least: number) {
  const sum = tools.reduce((all, tool) => all + (weights[tool] ?? 0), 0) || 1;
  return Object.fromEntries(tools.map((tool) => [tool, Math.max(least, Math.round(((weights[tool] ?? 0) / sum) * total))]));
}

// The calls made from schemas: for each tool as many as its share, as a random user, with every required argument and
// half the others, and one in ten with a required argument left out or the wrong type, which an app must refuse the
// same way each time.
export function fromSchemas(b: Builder, tools: any[], counts: Record<string, number>, users: string[], hint: (tool: string, name: string) => unknown) {
  const calls = tools.flatMap((tool) => Array.from({ length: counts[tool.name] ?? 0 }, () => tool));
  for (let i = calls.length - 1; i > 0; i--) {
    const j = Math.floor(b.rnd() * (i + 1));
    [calls[i], calls[j]] = [calls[j], calls[i]];
  }
  for (const tool of calls) {
    const schema: Schema = tool.inputSchema ?? {};
    const args = Object.fromEntries(Object.entries(schema.properties ?? {}).filter(([key]) => schema.required?.includes(key) || b.chance(0.5)).map(([key, inside]) => [key, value(b, inside, key, (name) => hint(tool.name, name))]).filter(([, made]) => made !== skip));
    if (b.chance(0.1)) {
      const key = b.pick(Object.keys(args).concat("none"));
      if (key !== "none") b.chance(0.5) ? delete args[key] : (args[key] = { wrong: true });
    }
    b.add(b.pick(users), tool.name, args);
  }
}
