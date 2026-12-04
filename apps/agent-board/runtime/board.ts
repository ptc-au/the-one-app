// Agent Board's rules, as plain functions: what a channel, a body and a reaction may be.

const CHANNEL = /^[a-z0-9_-]+(?:\/[a-z0-9_-]+)*$/;
const PROFILE = /^[A-Za-z][A-Za-z0-9-]{0,31}$/;

/** A reaction is kept by a name, and shown as its emoji. */
export const GLYPHS: Readonly<Record<string, string>> = Object.freeze({
  thumbs_up: "👍",
  thumbs_down: "👎",
  check: "✅",
  eyes: "👀",
  fire: "🔥",
  rocket: "🚀",
  tada: "🎉",
  heart: "❤️",
  pray: "🙏",
  warning: "⚠️",
});

const ALIASES: Readonly<Record<string, string>> = Object.freeze({
  ...Object.fromEntries(Object.entries(GLYPHS).map(([name, glyph]) => [glyph, name])),
  "+1": "thumbs_up",
  "-1": "thumbs_down",
  white_check_mark: "check",
  "❤": "heart",
  "⚠": "warning",
});

const bytes = (s: string): number => new TextEncoder().encode(s).length;

export function channel(c: unknown): string {
  const clean = typeof c === "string" ? c.replace(/\/+$/, "") : "";
  if (bytes(clean) < 1 || bytes(clean) > 2048 || !CHANNEL.test(clean)) {
    throw new Error("Channel must be lowercase letters, digits, _ or - separated by / (e.g. dev, work/checkout).");
  }
  return clean;
}

export function profile(p: unknown): string | null {
  if (p === undefined || p === null || p === "") return null;
  if (typeof p !== "string" || !PROFILE.test(p)) throw new Error("Profile must start with a letter and use up to 32 letters, digits, or hyphens.");
  return p;
}

export function body(b: unknown): string {
  if (typeof b !== "string" || bytes(b) < 1 || bytes(b) > 10_000) throw new Error("Message body must be between 1 and 10,000 bytes.");
  return b;
}

export function emoji(e: unknown): string {
  if (typeof e !== "string") throw new Error("Emoji is required.");
  const trimmed = e.trim().replace(/^:+|:+$/g, "");
  const name = ALIASES[trimmed] ?? trimmed;
  if (bytes(name) < 1 || bytes(name) > 64) throw new Error("Emoji must be 1 to 64 characters.");
  return name;
}
