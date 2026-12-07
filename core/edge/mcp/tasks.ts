// MCP's Tasks, as its extension `io.modelcontextprotocol/tasks` has them from MCP's 2026-07-28: a tool call a client starts, carries on from,
// checks back on with `tasks/get`, answers with `tasks/update` and cancels with `tasks/cancel`.
//
// An app makes a tool a task with `taskSupport: "optional" | "required"`. A client that says it takes tasks (in `_meta`,
// `io.modelcontextprotocol/clientCapabilities`) is answered a task for a call of one; one that doesn't is answered as always, and a call of one that's
// `required` is refused (-32021). A call is never a task for a sharing link's holder, or for whoever isn't a person.
//
// A task is its call, running in the `Tasks` object of whoever it runs for, so it carries on whatever its caller does. What it is is kept there when it's
// made and once it ends, for an hour after. One whose object was reset as it ran has failed. Only whoever started a task sees it: to anyone else it isn't
// there. Once a record is final it never changes (`end`), so whichever of its end, a cancel and a reset comes first is the task's.
import { DurableObject } from "cloudflare:workers";
import { invoked, type Input, type Principal } from "./front.ts";
import * as mcp from "./shape.ts";

type Json = any;

export const EXTENSION = "io.modelcontextprotocol/tasks";
const CAPABILITIES = "io.modelcontextprotocol/clientCapabilities";

/** How long a task is kept once it ends, and how often a client is asked to check on one at most and at least, in milliseconds: a quarter of its age between them, so a task that ends in a moment is seen to have ended in one. */
const KEPT = 3_600_000;
const POLL = 1_000;
const POLL_FIRST = 100;

const at = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
const millis = (iso: unknown) => (typeof iso === "string" ? Date.parse(iso) || 0 : 0);

/** The error a request is refused with when its client doesn't say it takes tasks and it needs one. */
export function required(id: unknown) {
  const why = "Missing required client capability";
  const data: Json = mcp.status(2, why);
  data.requiredCapabilities = { extensions: { [EXTENSION]: {} } };
  return { jsonrpc: "2.0", id, error: { code: -32021, message: why, data } };
}

/** Whether the request's `params` say its client takes tasks. */
export const capable = (params: Json) => typeof params?._meta?.[CAPABILITIES]?.extensions?.[EXTENSION] === "object";

const final = (record: Json) => ["completed", "failed", "cancelled"].includes(record.status);

/** What a task's id names: whoever it runs for, and its record's name among theirs. */
export function named(id: string): { subject: string; name: string } | null {
  const [subject, name] = id.split("/tasks/");
  if (!subject || !name || name.includes("/tasks/")) return null;
  const owner = subject === "network" || /^(users|groups)\/[^/]+$/.test(subject);
  return owner && /^\d+-[A-Za-z0-9_-]+$/.test(name) ? { subject, name } : null;
}

/** What a task's caller is shown of its record: MCP's task, without who started it and its tool. */
function shown(record: Json) {
  const { actor: _a, tool: _t, ...rest } = record;
  return rest;
}

const failed = (code: number, why: string, data?: Json) => ({ status: "failed", statusMessage: why, error: { code, message: why, data: data ?? mcp.status(2, why) } });
const lost = () => {
  const why = "Its Actor was reset while it ran this, so it may or may not have been done";
  return failed(-32603, why, mcp.status(14, why, "SERVER_STOPPED"));
};

/** What a task whose call is over answers: `get` its record, anything else nothing. */
const over = (method: string, record: Json) => ({ resultType: "complete", ...(method === "get" ? shown(record) : {}) });

/** The outcome of a request about a task: what to answer, or that it isn't there, or that it's gone. */
export type Handled = { result: Json } | { missing: true } | { gone: string } | { unknown: true };

/** One person's, group's or the network's tasks. */
export class Tasks extends DurableObject<Env> {
  /** The tasks this object is running now, by id. */
  #running = new Set<string>();

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => void ctx.storage.sql.exec("create table if not exists task (id text primary key, record text not null)"));
  }

  #read(id: string): Json | null {
    const row = this.ctx.storage.sql.exec("select record from task where id = ?", id).toArray()[0];
    return row ? JSON.parse(row.record as string) : null;
  }

  #write(record: Json) {
    this.ctx.storage.sql.exec("insert or replace into task values (?, ?)", record.taskId, JSON.stringify(record));
  }

  /** Ends the task as `changes` say, unless it ended: its first end is its end. */
  #end(id: string, changes: Json): Json {
    const record = this.#read(id) ?? {};
    if (final(record)) return record;
    const now = Date.now();
    Object.assign(record, changes, { lastUpdatedAt: at(now), ttlMs: now - millis(record.createdAt) + KEPT });
    this.#write(record);
    return record;
  }

  /** Runs the call in `input` as a task for `who`: accepted once its record is kept, which is what's answered, and the call goes on, its result kept once it ends. */
  async start(input: Input, who: Principal): Promise<Json> {
    const created = Date.now();
    const name = `${created}-${btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(18)))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "")}`;
    const id = `${who.subject}/tasks/${name}`;
    const record = { taskId: id, status: "working", createdAt: at(created), lastUpdatedAt: at(created), ttlMs: null, pollIntervalMs: POLL_FIRST, actor: who.actor, tool: input.call.params?.name };
    this.#write(record);
    this.#running.add(id);
    // What isn't over by then, whose object was reset, is found lost and removed.
    if ((await this.ctx.storage.getAlarm()) === null) await this.ctx.storage.setAlarm(created + KEPT);
    // The call goes on after this answers.
    void invoked(this.env, input, who)
      .then(
        (response) => (response.error ? { status: "failed", statusMessage: response.error.message, error: response.error } : { status: "completed", result: response.result }),
        (error: Error) => failed(-32603, `It ended without an answer: ${error?.message ?? error}`),
      )
      .then((changes) => this.#end(id, changes))
      .finally(() => this.#running.delete(id));
    return { ...shown(record), resultType: "task" };
  }

  /** Answers `tasks/get`, `tasks/update` or `tasks/cancel` of `id` for `actor`. */
  handle(method: string, id: string, actor: string): Handled {
    let record = this.#read(id);
    if (!record) return { unknown: true };
    if (record.actor !== actor) return { missing: true };
    if (final(record) && Date.now() > millis(record.createdAt) + record.ttlMs) {
      this.ctx.storage.sql.exec("delete from task where id = ?", id);
      return { gone: "Failed to retrieve task: Task has expired" };
    }
    if (!final(record) && !this.#running.has(id)) record = this.#end(id, lost());
    if (final(record)) return { result: over(method, record) };
    if (method === "get") {
      const polled = Math.min(Math.max((Date.now() - millis(record.createdAt)) / 4, POLL_FIRST), POLL);
      return { result: { resultType: "complete", ...shown(record), pollIntervalMs: polled } };
    }
    if (method === "update") return { result: { resultType: "complete" } };
    this.#running.delete(id);
    this.#end(id, { status: "cancelled", statusMessage: "It was cancelled." });
    return { result: { resultType: "complete" } };
  }

  /** Removes what ended over an hour ago, and has those whose object was reset as they ran fail, so none is kept for long, however few are asked about again. */
  async alarm() {
    const now = Date.now();
    for (const row of this.ctx.storage.sql.exec("select id, record from task").toArray()) {
      const record = JSON.parse(row.record as string);
      if (final(record)) {
        if (now > millis(record.createdAt) + record.ttlMs) this.ctx.storage.sql.exec("delete from task where id = ?", row.id);
      } else if (!this.#running.has(row.id as string)) {
        this.#end(row.id as string, lost());
      }
    }
    const next = this.ctx.storage.sql.exec("select record from task").toArray().map((r) => JSON.parse(r.record as string));
    if (next.length) await this.ctx.storage.setAlarm(now + KEPT);
  }
}
