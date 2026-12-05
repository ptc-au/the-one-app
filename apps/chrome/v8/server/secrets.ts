// Hides what's shaped like a secret in the text of a page, as `snapshot` and the other tools that answer with it give
// it: an agent reads it, and any site may show one (a Copy button's name holds a client secret, a page prints a token it
// has just made).
//
// The patterns are Gitleaks' default rules, `gitleaks.json`, its `config/gitleaks.toml` (MIT, pinned to the tag its
// `source` names) as JSON, since an app has no TOML parser. A rule is applied as Gitleaks does: only where one of its
// keywords is in the text, and what its regex matches, in its `secretGroup` (else its first group, else the whole match),
// is a secret unless its entropy is under the rule's or an allowlist's regex matches it. Each secret becomes `••••••`.
import type { Env } from "one";

interface Rule {
  readonly id: string;
  readonly regex: string;
  readonly keywords: readonly string[];
  readonly entropy?: number;
  readonly secretGroup?: number;
  readonly allow?: readonly { readonly regexes: readonly string[]; readonly target?: string }[];
}

interface Rules {
  readonly rules: readonly Rule[];
  readonly allow: { readonly regexes: readonly string[]; readonly stopwords: readonly string[] };
}

const MASK = "••••••";
// What Gitleaks has no rule for: Google's OAuth client secrets (GitHub's secret scanning documents the format).
const MORE: Rule = { id: "google-oauth-client-secret", regex: "GOCSPX-[A-Za-z0-9_-]{28}", keywords: ["gocspx-"] };
// Gitleaks' guess at a secret from the words around it, made for source code. In a page's text those are the labels and
// sentences of ordinary pages.
const GENERIC = "generic-api-key";
// How far from a keyword Gitleaks' regexes look: up to 100 characters before it and, after it, as long as a private key.
const LEAD = 100;
const REACH = 8192;

// Go's regexes (RE2) write their flags as `(?i)`, which JavaScript's take as a flag of the whole. (`(?i:...)` and `(?-i:...)`
// are JavaScript's own too.)
function compile(source: string, flags: string): RegExp {
  const lead = [...source.matchAll(/\(\?([ims]+)\)/g)].map((m) => m[1]).join("");
  return new RegExp(source.replace(/\(\?[ims]+\)/g, ""), [...new Set(flags + lead)].join(""));
}

function entropy(secret: string): number {
  const counts = new Map<string, number>();
  for (const ch of secret) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  const size = [...secret].length;
  let bits = 0;
  for (const count of counts.values()) bits -= (count / size) * Math.log2(count / size);
  return bits;
}

// Overlapping or touching ranges as one.
function merge(ranges: [number, number][]): [number, number][] {
  const sorted = [...ranges].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const out: [number, number][] = [];
  for (const [from, to] of sorted) {
    const last = out[out.length - 1];
    if (last && from <= last[1]) last[1] = Math.max(last[1], to);
    else out.push([from, to]);
  }
  return out;
}

/** `text` with each secret in it as `••••••`. */
export async function mask(env: Env<"ASSETS">, text: string): Promise<string> {
  const file = (await (await env.ASSETS.fetch("server/gitleaks.json")).json()) as Rules;
  const lower = text.toLowerCase();
  const found: [number, number][] = [];
  for (const rule of [...file.rules, MORE]) {
    if (rule.id === GENERIC) continue;
    const windows: [number, number][] = [];
    for (const keyword of rule.keywords) {
      for (let at = lower.indexOf(keyword); at >= 0; at = lower.indexOf(keyword, at + 1)) {
        windows.push([Math.max(at - LEAD, 0), Math.min(at + keyword.length + REACH, text.length)]);
      }
    }
    if (windows.length === 0) continue;
    const regex = compile(rule.regex, "gd");
    for (const [from, to] of merge(windows)) {
      for (const hit of text.slice(from, to).matchAll(regex)) {
        const indices = (hit as RegExpMatchArray & { indices: ([number, number] | undefined)[] }).indices;
        const group = rule.secretGroup === 0 ? 0 : (rule.secretGroup ?? (hit.length > 1 ? 1 : 0));
        const span = indices[group];
        if (!span || span[1] <= span[0]) continue;
        const secret = text.slice(from + span[0], from + span[1]);
        if (entropy(secret) < (rule.entropy ?? 0)) continue;
        if (allowed(secret, hit[0], rule.allow ?? [], file.allow)) continue;
        found.push([from + span[0], from + span[1]]);
      }
    }
  }
  let out = "";
  let at = 0;
  for (const [from, to] of merge(found)) {
    out += text.slice(at, from) + MASK;
    at = to;
  }
  return out + text.slice(at);
}

function allowed(secret: string, match: string, own: NonNullable<Rule["allow"]>, global: Rules["allow"]): boolean {
  const lower = secret.toLowerCase();
  return (
    global.stopwords.some((w) => lower.includes(w)) ||
    global.regexes.some((r) => compile(r, "").test(secret)) ||
    own.some(({ regexes, target }) => regexes.some((r) => compile(r, "").test(target === "match" ? match : secret)))
  );
}
