// Trace validation of the sign-in edge: its live requests, as each said its statements (`one.statements`, `traced.ts`),
// run against what the checks ran (`qr.ts`, in every interleaving its scenarios allow):
//
//   bun apps/sign-in/edge/checks/trace-validation.ts [hours, 1 if left out, up to 24]
//
// with `one` signed in to the network. It reads the spans from GreptimeDB in SQL (`one greptimedb sql`), then says:
// - for each request, whether the checks ran a request that said the same statements, in the same order, changing rows
//   where it did: one they never ran is a path no scenario covers, or code the checks' environment doesn't run alike.
//   One that only reads matters only beside one that changes what it reads, but it's covered the same way, so a pair of
//   them can be. Only statements on tables the checks change are compared: the rest (what a Worker reads as it
//   starts, the network's settings) no interleaving of requests changes;
// - for each two requests that ran at once and changed a table both used, whether the checks ran those two in the
//   order D1 ran their statements on it: one they never ran is an interleaving no invariant was checked in.
// A request whose statements D1 answered at overlapping times could have run either way, so either order covers it.
import { label } from "../../../../tooling/explore/d1.ts";
import { explore, type Run } from "../../../../tooling/explore/explore.ts";
import type { Said } from "../traced.ts";

type Statement = { sql: string; changed: boolean; start: number; end: number };
type Request = { name: string; at: number; statements: Statement[] };

const compact = (sql: string) => sql.replace(/\s+/g, " ").trim();
/** What a request said, as one list of statements: a batch's each in turn, as D1 runs them. */
const flat = (said: Said[]): Statement[] =>
  said.flatMap(({ sql, changes, start, end }) =>
    Array.isArray(sql) ? sql.map((one, i) => ({ sql: compact(one), changed: (changes as number[])[i] > 0, start, end })) : [{ sql: compact(sql), changed: (changes as number) > 0, start, end }],
  );
const shape = (statements: Pick<Statement, "sql" | "changed">[]) => statements.map((s) => `${s.sql}${s.changed ? " [changed]" : ""}`).join("\n");
const writes = (sql: string) => !/^select\b/i.test(sql);
const tableOf = (sql: string) => label(sql).split(" ")[1];

// What the checks ran: each request's statements, each run's order of every request's statements, and the tables
// they change.
const ran = { shapes: new Set<string>(), orders: [] as { who: string; sql: string }[][], changed: new Set<string>() };
const logs: { who: string; sql: string; changes: number }[][] = [];
const { scenarios } = await import("./qr.ts");
for (const scenario of scenarios) {
  const always = scenario.always;
  scenario.always = (r: Run) => {
    const log: { who: string; sql: string; changes: number }[] = r.world.db.log;
    logs.push(log.filter((s) => s.who).map((s) => ({ ...s, who: `${scenario.name}/${s.who}`, sql: compact(s.sql) })));
    for (const s of log) if (s.who && writes(s.sql)) ran.changed.add(tableOf(s.sql));
    return always(r);
  };
  await explore(scenario);
}
const kept = (sql: string) => ran.changed.has(tableOf(sql));
for (const log of logs) {
  const order = log.filter((s) => kept(s.sql));
  for (const who of new Set(order.map((s) => s.who))) ran.shapes.add(shape(order.filter((s) => s.who === who).map((s) => ({ sql: s.sql, changed: s.changes > 0 }))));
  ran.orders.push(order);
}

// What ran live.
const hours = Number(process.argv[2] ?? 1);
const live: Request[] = [];
// Requests to it, calls from other Workers (`Who`) and its cron jobs (`traced.ts`), from the network's telemetry in
// GreptimeDB (the skill `greptimedb`), whose span attributes are columns of their own.
const named = ["POST /sign-in", "GET /sign-in", "Who/", "cron sign-in"].map((name) => `span_name LIKE '${name}%'`).join(" OR ");
const sql = `SELECT span_name, timestamp, json_extract_string(span_attributes, '$."one.statements"') FROM opentelemetry_traces WHERE (${named}) AND json_extract_string(span_attributes, '$."one.statements"') IS NOT NULL AND timestamp > now() - INTERVAL '${hours} hours' ORDER BY timestamp`;
const answer = Bun.spawnSync(["one", "greptimedb", "sql", "--sql", sql], { stderr: "inherit" });
if (answer.exitCode !== 0) throw new Error("one greptimedb sql failed");
for (const [name, start, said] of JSON.parse(answer.stdout.toString()).results[0].rows as [string, string | number, string][]) {
  const statements = flat(JSON.parse(said)).filter((s) => kept(s.sql));
  if (statements.length) live.push({ name, at: typeof start === "string" ? Date.parse(start) : Math.round(start / 1e6), statements });
}

// Each request: did the checks run one like it?
const byRoute = new Map<string, { requests: number; read: number; covered: number; missed: Map<string, number> }>();
for (const request of live) {
  const route = byRoute.get(request.name) ?? { requests: 0, read: 0, covered: 0, missed: new Map() };
  byRoute.set(request.name, route);
  route.requests++;
  if (!request.statements.some((s) => s.changed)) route.read++;
  const said = shape(request.statements);
  if (ran.shapes.has(said)) route.covered++;
  else route.missed.set(said, (route.missed.get(said) ?? 0) + 1);
}

// Each two at once that changed a table both used: the order D1 ran their statements on it in, and whether a run of the
// checks had two requests saying those statements in that order.
const at = (r: Request) => [r.statements[0].start, r.statements.at(-1)!.end];
const pairs: { a: Request; b: Request; order: string; covered: boolean }[] = [];
for (const [i, a] of live.entries())
  for (const b of live.slice(i + 1)) {
    const [[a0, a1], [b0, b1]] = [at(a), at(b)];
    if (a1 < b0 || b1 < a0) continue;
    const shared = new Set(a.statements.map((s) => tableOf(s.sql)).filter((t) => b.statements.some((s) => tableOf(s.sql) === t)));
    const on = (r: Request) => r.statements.filter((s) => shared.has(tableOf(s.sql)));
    if (![...on(a), ...on(b)].some((s) => writes(s.sql))) continue;
    // Statements answered at overlapping times are unordered: only one answered before the other was sent is ordered.
    const before = (x: Statement, y: Statement) => x.end <= y.start;
    const constraints = on(a).flatMap((x) => on(b).flatMap((y) => (before(x, y) ? [[x.sql, y.sql, "a"]] : before(y, x) ? [[y.sql, x.sql, "b"]] : [])));
    const order = [...on(a).map((s) => ({ who: "a", ...s })), ...on(b).map((s) => ({ who: "b", ...s }))].sort((x, y) => x.start - y.start).map((s) => `${s.who} ${label(s.sql)}`).join(", ");
    // A run covers it where two of its requests said these statements, in the order every constraint asks.
    const covered = ran.orders.some((run) => {
      const who = [...new Set(run.map((s) => s.who))];
      return who.some((x) =>
        who.some((y) => {
          if (x === y) return false;
          const mine = (w: string, r: Request) => shape(run.filter((s) => s.who === w).map((s) => ({ sql: s.sql, changed: false }))) === shape(r.statements.map((s) => ({ sql: s.sql, changed: false })));
          if (!mine(x, a) || !mine(y, b)) return false;
          const index = (w: string, sql: string) => run.findIndex((s) => s.who === w && s.sql === sql);
          return constraints.every(([first, then, side]) => (side === "a" ? index(x, first) < index(y, then) : index(y, first) < index(x, then)));
        }),
      );
    });
    pairs.push({ a, b, order, covered });
  }

console.log(`${live.length} sign-in requests used tables the checks change (${[...ran.changed].join(", ")}) in the last ${hours} hour(s); the checks ran ${ran.shapes.size} kinds of request.`);
for (const [name, route] of [...byRoute].sort((x, y) => y[1].requests - x[1].requests)) {
  console.log(`${route.covered === route.requests ? "ok    " : "MISSED"} ${name}: ${route.requests} requests (${route.read} only read), ${route.covered} like one the checks ran`);
  for (const [said, count] of route.missed) console.log(`  ${count}× ${said.split("\n").map((sql) => label(sql)).join(", ")}`);
}
const missed = pairs.filter((p) => !p.covered);
console.log(`${pairs.length} pairs ran at once and changed a table both used; ${pairs.length - missed.length} in an order the checks ran.`);
for (const { a, b, order } of missed) console.log(`  ${a.name} (a) and ${b.name} (b) at ${new Date(a.at).toISOString()}: ${order}`);
process.exit(0);
