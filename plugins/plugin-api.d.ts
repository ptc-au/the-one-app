// The public Plugin API. Every plugin gets this same `ctx`, whoever wrote it.
//
// Rules One Core keeps for every call:
// - A handler runs as the person or agent who called it. `ctx` calls inside it can do no more than they can.
// - One Core checks a tool or method's `permission` before its handler runs.
// - Everything that crosses `ctx` is plain JSON, except the handlers a plugin registers. Bytes are base64 text.
// - A `ctx` call outside the plugin's `caps` fails.

type Json = any;
type Role = "viewer" | "member" | "editor" | "admin";
type JsonSchema = Record<string, Json>;

interface OnePlugin {
  id: string;
  setup(ctx: Ctx): void | Promise<void>;
}

interface Thing {
  id: string;
  type_id: string;
  title: string;
  parent_id: string | null;
  config: Record<string, Json>;
}

/** Who is calling, and on which Thing. For `ctx.tool`, `ctx.share` and surfaces, `thing` is the workspace it was called from. */
interface Call {
  thing: Thing;
  actor: { id: string; kind: "user" | "agent" | "service"; session_id: string | null };
}

/** `ctx.call` says who called and on which Thing. */
type Handler<In = Json, Out = Json> = (input: In, ctx: Ctx) => Out | Promise<Out>;

/** Offered to people, agents, the `one` CLI and `/mcp`. */
interface Tool {
  /** Small letters, digits, "-" and "_". One name is used once in the whole network. */
  name: string;
  description: string;
  permission: string;
  input_schema: JsonSchema;
  handler: Handler;
}

/** Called by screens and other plugins. Not in the tool catalog. */
interface Method {
  permission: string;
  handler: Handler;
}

interface ThingType {
  type_id: string;
  title: string;
  /** Can hold other Things. */
  is_workspace: boolean;
  /** Can't hold a workspace. */
  leaf: boolean;
  /** Each named permission and the lowest role that has it. */
  permissions: { permission: string; title: string; role: Role }[];
  config_schema: JsonSchema;
  tools: Tool[];
  methods: Record<string, Method>;
}

type LayoutTree =
  | { type: "column" | "row"; children: LayoutTree[]; gap?: number; align?: string }
  | { type: "text"; text: string; style?: "title" | "body" | "caption" | "mono"; color?: string }
  | { type: "button"; title: string; action: string }
  | { type: "row_item"; title: string; subtitle?: string; icon?: string; unread?: boolean; action?: string }
  | { type: "image"; blob: string; alt: string }
  | { type: "progress"; value: number }
  | { type: "spacer" };

interface Surface {
  id: string;
  title: string;
  icon: string;
  placement: "sidebar" | "tab";
  /** "layout" draws what `render` returns. "web" is the built-in browser view. */
  view: "layout" | "web";
  opens?: { schemes: string[]; handler: Handler };
  badge?: Handler<null, number>;
  render?: Handler<null, LayoutTree>;
  on_action?: Handler<string, void>;
}

interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/** A command with its signature. The device checks it. Neither a plugin nor the server can make one. */
interface SignedCommand {
  kind: "SessionTurn" | "SessionApproval" | "ScheduledPrompt" | "InstallDeviceService" | "SyncAgentContext";
  payload: Json;
  signature: Json;
}

interface Database {
  /** Core opens the file read-only, so this can't change anything whatever the SQL says. */
  query(sql: string, params?: Json[]): Promise<Record<string, Json>[]>;
  /** Gives back how many rows changed. */
  exec(sql: string, params?: Json[]): Promise<number>;
}

interface CodeRun {
  status: "done" | "suspended" | "failed";
  value?: Json;
  error?: string;
  logs: string[];
  /** PSB1 bytes when `status` is "suspended". */
  snapshot?: string;
  /** When Core should wake a suspended run. Null means it waits for an event. */
  wake_at?: number | null;
}

interface BrowserTab {
  id: string;
  profile_id: string;
  url: string;
  title: string;
}

interface Ctx {
  call: Call;
  thing: {
    register(type: ThingType): void;
    get(id: string): Promise<Thing | null>;
    list(filter: { type_id?: string; parent_id?: string }): Promise<Thing[]>;
    /** From the root workspace down to the Thing itself. */
    path(id: string): Promise<Thing[]>;
    /** Things this one is connected to. */
    connections(id: string): Promise<Thing[]>;
    create(input: { type_id: string; parent_id: string; title: string; config: Json; connections?: string[] }): Promise<Thing>;
    /** `config` is merged key by key. A null value removes the key. */
    update(id: string, change: { title?: string; config?: Json }): Promise<Thing>;
    delete(id: string): Promise<void>;
    /** Calls a method or a tool. */
    call(id: string, method: string, input: Json): Promise<Json>;
  };
  tool: {
    /** A tool that isn't tied to one Thing. Its `permission` is a role in the workspace it's called from. */
    register(tool: Tool): void;
    /** Replaces the tools one Thing adds to the catalog. Core saves the list and calls `method` with `{ tool, input }`. */
    sync(thing_id: string, tools: Omit<Tool, "handler">[], method: string): Promise<void>;
  };
  hook: {
    /** Runs before an action. Return `{ veto: "why" }` to stop it. A hook can never grant anything. */
    on(name: string, handler: (action: { name: string; subject: string; input_json: string; permissions: string[] }, ctx: Ctx) => Promise<{ veto: string } | void>): void;
    run(name: string, input: Json): Promise<{ veto: string | null }>;
    /** Passes a value through every `ctx.transform` for this name. */
    apply<T>(name: string, value: T): Promise<T>;
  };
  /** Changes a value on its way through. Return the new value. */
  transform(name: string, handler: Handler): void;
  contract: {
    define(contract: { name: string; methods: string[] }): void;
    /** The plugin that defines the contract must be in `requires`. */
    provide(contract: "SessionDriver", id: string, driver: SessionDriver): void;
    /** The ids of everything that provides it. */
    list(contract: string): Promise<string[]>;
    call(contract: string, id: string, method: string, input: Json): Promise<Json>;
  };
  surface: { register(surface: Surface): void };
  /** Puts an entry in the system share sheet. */
  share: { register(target: { title: string; types: string[]; handler: Handler }): void };
  event: {
    /** Core sends `thing.created`, `thing.updated` and `thing.deleted` itself, with `{ thing_id, type_id, changed }`.
     * `changed` lists the config keys that were set or removed, or `title`, `parent` or `secret`. */
    /** The name must start with the plugin's own id and a dot. */
    emit(name: string, payload: Json): Promise<void>;
    on(name: string, handler: Handler<Json, void>): void;
  };
  jobs: {
    /** One job per `name` and `key`. Scheduling it again replaces the waiting one. It never runs twice
     * at once: if it's running now, the new one starts after. It runs as whoever scheduled it. */
    schedule(job: { name: string; key: string; at?: number; cron?: string; timezone?: string; payload: Json }): Promise<{ next_at: number }>;
    cancel(name: string, key: string): Promise<void>;
    on(name: string, handler: Handler<Json, void>): void;
  };
  /** The plugin's own SQLite file. */
  db: Database & {
    /** The file that belongs to one Thing. */
    open(thing_id: string): Database & { snapshot(): Promise<{ hash: string; size: number }> };
  };
  blobs: {
    /** Gives back the blob's id. */
    put(base64: string): Promise<string>;
    get(id: string): Promise<string | null>;
  };
  http: {
    /** Header names in the answer are lower-case. A body has to be text. */
    fetch(url: string, options?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<HttpResponse>;
    /** Pages under a Thing's own address. */
    serve(type_id: string, handler: Handler<{ method: string; path: string; query: Record<string, string>; headers: Record<string, string>; body: string }, HttpResponse>): void;
  };
  /** A placeholder for a connected secret, to put in a request. Core swaps in the real value after it checks the
   * connection's host and path rules, so plugin code never sees it. */
  secret(connection: string): Promise<string>;
  sign: {
    /** Asks a device that holds the caller's key to sign. `device` null means any of the owner's devices will accept it. */
    request(command: { kind: SignedCommand["kind"]; device: string | null; payload: Json }): Promise<SignedCommand>;
  };
  code: {
    /** Calls one function that a Thing's code exports, with that Thing's connections. Pass `snapshot` to carry on. */
    run(input: { thing_id: string; source: string; method: string; input: Json; actor: Call["actor"]; snapshot?: string }): Promise<CodeRun>;
    /** Gets a file from git at an exact commit and checks who signed it. */
    fetch(source: { url: string; ref: string; signer: string; path: string }): Promise<{ code: string; commit: string; signer: string }>;
  };
  device: {
    process: {
      /** Runs to the end. No shell, so arguments are never re-read as commands. */
      run(device: string, input: { command: string; args: string[]; cwd?: string; stdin?: string; timeout_ms?: number }): Promise<{ code: number; stdout: string; stderr: string }>;
      /** `env` is added to the device's own environment. */
      spawn(device: string, input: { command: string; args: string[]; cwd?: string; env?: Record<string, string>; signed?: SignedCommand[] }): Promise<{ id: string }>;
      /** Whole lines only. Waits up to `wait_ms` for the first one. */
      read(device: string, id: string, options: { wait_ms: number }): Promise<{ lines: string[]; exited: boolean; code: number | null; stderr: string }>;
      /** An approval passes its signed command, so the device can check that a person gave it. `end` closes stdin. */
      write(device: string, id: string, text: string, options?: { end?: boolean; signed?: SignedCommand }): Promise<void>;
      kill(device: string, id: string): Promise<void>;
    };
    pty: {
      spawn(device: string, input: { command?: string; args?: string[]; cwd?: string; cols: number; rows: number }): Promise<{ id: string }>;
      write(device: string, id: string, data: string): Promise<void>;
      resize(device: string, id: string, cols: number, rows: number): Promise<void>;
      read(device: string, id: string, options: { after: number; wait_ms: number }): Promise<{ data: string; next: number; screen: string; exited: boolean; code: number | null }>;
      close(device: string, id: string): Promise<void>;
    };
    files: {
      list(device: string, path: string): Promise<{ name: string; kind: "file" | "folder"; size: number }[]>;
      read(device: string, path: string): Promise<{ text: string }>;
    };
    /** Code and signed helpers installed on a device. */
    native: {
      install(device: string, signed: SignedCommand): Promise<void>;
      remove(device: string, thing_id: string): Promise<void>;
      call(device: string, input: { thing_id: string; method: string; input: Json }): Promise<{ value: Json; logs: string[] }>;
    };
    /** The device orders and signs each frame. The server only keeps a copy. Needs `send` on the session, not a cap. */
    transcript: {
      append(device: string, session_id: string, frame: { role: "user" | "assistant" | "tool" | "system"; content: Json }): Promise<{ seq: number }>;
      /** Core drops nothing: a frame that fails its signature check makes this fail. */
      read(session_id: string, options: { after: number; limit: number }): Promise<{ seq: number; role: string; content: Json; device: string }[]>;
    };
  };
  browser: {
    tabs(): Promise<BrowserTab[]>;
    open(input: { profile_id: string; url: string; focus: boolean }): Promise<BrowserTab>;
    navigate(tab: string, url: string): Promise<BrowserTab>;
    close(tab: string): Promise<void>;
    /** The page as an accessibility tree. Each element has a `ref` to act on. */
    snapshot(tab: string): Promise<{ url: string; title: string; tree: string }>;
    click(tab: string, ref: string): Promise<void>;
    fill(tab: string, ref: string, text: string): Promise<void>;
    screenshot(tab: string): Promise<{ hash: string; size: number }>;
    console(tab: string, limit: number): Promise<{ level: string; text: string }[]>;
    network(tab: string, limit: number): Promise<{ method: string; url: string; status: number }[]>;
    configure(profile_id: string, settings: { extensions: string[]; native_messaging: string[]; sync_cookies: boolean }): Promise<void>;
    /** Core seals the cookies to the owner's devices. The plugin never sees them. */
    sync_cookies(profile_id: string): Promise<{ synced_at: number }>;
  };
  notify: {
    /** Shows a notification on someone's devices. Core runs `notify.before` first. */
    send(input: { user_id: string; title: string; body: string; thing_id?: string; topic?: string }): Promise<{ delivered: boolean; reason?: string }>;
  };
}

// --- The SessionDriver contract, which the `session` plugin calls ---

interface ContextPart {
  source: string;
  text: string;
  signed?: SignedCommand;
}

interface TurnStart {
  session_id: string;
  device: string;
  cwd: string;
  prompt: string;
  model: string | null;
  options: Record<string, Json>;
  /** The agent's own id for this conversation, from the last turn. */
  native_id: string | null;
  context: ContextPart[];
  signed: SignedCommand[];
}

type DriverEvent =
  | { type: "delta"; channel: "text" | "thinking"; text: string }
  | { type: "tool_start"; id: string; name: string; input: Json }
  | { type: "tool_end"; id: string; ok: boolean; output: string }
  | { type: "approval_request"; id: string; title: string; detail: Json }
  | { type: "done"; status: "completed" | "interrupted" }
  | { type: "error"; message: string };

/** Plain JSON that `session` saves after every step, so a turn outlives a restart. `device` and `process` are always set. */
type DriverState = { device: string; process: string; native_id: string | null } & Record<string, Json>;

interface SessionDriver {
  /** `options_schema` is the settings a person can pick, besides the model. */
  describe(): Promise<{ title: string; options_schema: JsonSchema }>;
  models(input: { device: string; options: Record<string, Json> }): Promise<{ id: string; title: string; efforts?: string[] }[]>;
  start(turn: TurnStart): Promise<DriverState>;
  /** Reads what's new. The turn is over after a "done" or "error" event. */
  poll(state: DriverState): Promise<{ state: DriverState; events: DriverEvent[] }>;
  answer(input: { state: DriverState; id: string; allow: boolean; signed: SignedCommand }): Promise<DriverState>;
  /** Asks the agent to stop. It still ends with a "done" event. */
  interrupt(state: DriverState): Promise<DriverState>;
  /** For an agent that doesn't stop when asked. */
  kill(state: DriverState): Promise<void>;
}
