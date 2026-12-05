// What two builds of an app legitimately answer differently, made the same so a diff shows only what's wrong:
//  - an id (`msg_` and the like, a long hex string, or a group named for nothing it's called) is random: it becomes `<id 1>`, `<id 2>` in the order it first
//    appears in the answers, so the same ids in the same places stay the same and a wrong one is still a difference;
//  - a time is the clock's: an ISO time becomes `<time>`, as does a number under a key that names a time (`*_at`,
//    `lease_until`, `expires`) when it's a time in seconds or milliseconds;
//  - a token, secret or sharing link an app makes, and the id of a request an error says it was, is random: `<secret>`;
//  - the order of an object's keys means nothing in JSON (Elixir gives a small map's in alphabetical order, JavaScript in
//    the order they were set), so keys are read in alphabetical order, which is the order ids are numbered in;
//  - a list an app keeps as a set, not in an order (`needs`, `readied`: Elixir's maps give them in a random id's order), is sorted.
//  - a pair of duplicate receipts (`a`, `b`, `keep`) and the list of pairs (`duplicates`) are in the order of their random ids, so
//    each is put in the order of what it says, with its ids and times left out.
// Everything else, the order of a list included, has to match.
const ID = /(?<![A-Za-z0-9_-])(?:[a-v0-9]{26}|[a-z]{2,8}_[A-Za-z0-9_-]{10,}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|r-\d{12,}|[0-9a-f]{16,}|uploads\/[0-9a-f]{32}|group-[a-z0-9]{8}|(?=[A-Za-z0-9_-]{0,11}[0-9])(?=[A-Za-z0-9_-]{0,11}[A-Za-z])[A-Za-z0-9_-]{12})(?![A-Za-z0-9_-])/g;
const TIME = /\b\d{4}-\d\d-\d\dT\d\d:\d\d(?::\d\d(?:\.\d+)?)?(?:Z|[+-]\d\d:\d\d)\b/g;
const TIME_KEY = /(?:_at|_until|_by|at|until|expires|expiry|deadline|time|timestamp|due)$/i;
const SECRET_KEY = /^(?:token|secret|password|key|requestId|link)$/i;
const SETS = new Set(["needs", "readied"]);

// What something says, without its random ids and its times, to put what comes in a random id's order in one order.
const content = (value: unknown) => JSON.stringify(value).replace(ID, "").replace(/\d{10,}/g, "");

// Duplicate receipts in the order of what they say (`claims_duplicates`).
function ordered(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(ordered);
  if (!value || typeof value !== "object") return value;
  const object = Object.fromEntries(Object.entries(value).map(([name, item]) => [name, ordered(item)])) as Record<string, any>;
  if (object.a && object.b && "keep" in object && content(object.a) > content(object.b)) [object.a, object.b] = [object.b, object.a];
  if (Array.isArray(object.duplicates)) object.duplicates.sort((x: unknown, y: unknown) => content(x).localeCompare(content(y)));
  return object;
}

export function normalize(value: unknown, ids = new Map<string, number>()): unknown {
  const id = (text: string) => text.replace(ID, (found) => `<id ${ids.set(found, ids.get(found) ?? ids.size + 1).get(found)}>`);
  const walk = (inside: unknown, key = ""): unknown => {
    if (typeof inside === "string") return SECRET_KEY.test(key) ? "<secret>" : id(inside.replace(TIME, "<time>"));
    if (typeof inside === "number") return TIME_KEY.test(key) && (inside > 1e9 || inside < 0) ? "<time>" : inside;
    if (Array.isArray(inside)) {
      const items = inside.map((item) => walk(item, key));
      return SETS.has(key) ? items.sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b))) : items;
    }
    if (inside && typeof inside === "object")
      return Object.fromEntries(Object.entries(inside).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, item]) => [name, walk(item, name)]));
    return inside;
  };
  return walk(ordered(value));
}

// The differences between two answer lists, as `step tool path: was, now`.
export function differences(was: unknown, now: unknown, path = "", out: string[] = []): string[] {
  if (JSON.stringify(was) === JSON.stringify(now)) return out;
  if (was && now && typeof was === "object" && typeof now === "object" && Array.isArray(was) === Array.isArray(now)) {
    for (const key of new Set([...Object.keys(was), ...Object.keys(now)])) differences((was as any)[key], (now as any)[key], `${path}${path ? "." : ""}${key}`, out);
  } else out.push(`${path}: ${JSON.stringify(was)?.slice(0, 200)} -> ${JSON.stringify(now)?.slice(0, 200)}`);
  return out;
}

// An answer as it would be on a network that has only `apps`: what's about another app (a list's item whose `app` or
// `name` is that app's, or a skill named for it) left out. For comparing a server that runs some of a network's apps,
// as the V8 runtime's `serve` does beside One Core's, with one that runs them all.
export function only(value: unknown, apps: Set<string>): unknown {
  const other = (name: unknown) => typeof name === "string" && !apps.has(name.split("/").pop()!.replace(/^localhost-/, ""));
  if (Array.isArray(value)) return value.filter((item) => !(item && typeof item === "object" && other((item as any).app ?? (item as any).name))).map((item) => only(item, apps));
  if (value && typeof value === "object")
    return Object.fromEntries(Object.entries(value).filter(([key]) => !(key.startsWith("localhost-") && other(key))).map(([key, item]) => [key, only(item, apps)]));
  return value;
}
