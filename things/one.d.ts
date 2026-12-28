// What a Thing's code gets from its host. Types only: `import type` from here is erased before the code runs.
//
// A service or widget is a module of exported functions. The host calls one by name with `(input, ctx)`:
//   service   `tools()` lists what it offers, one export per tool answers it, and `fetch(request, ctx)` serves pages
//   widget    `render(size, ctx)` draws it, and `onAction(action, ctx)` answers a press
//
// Everything that crosses `ctx` is plain JSON, so a run can be saved while it waits and carried on later.

export type Json = any;

export interface Context {
  /** Who is calling. `user` is the id of the person, also when their agent calls, and `name` is what they are called. `role` is theirs on this Thing. */
  actor: { id: string; kind: "user" | "agent" | "service"; user: string; name?: string; role: "viewer" | "member" | "editor" | "admin" | null; thread_id: string | null };
  /** The caller's local time with its offset, such as 2026-12-24T01:30:00+10:00. */
  now: string;
  /** This Thing's config. */
  config: Record<string, Json>;
  /** The connected `database` Thing. One statement a call, each its own transaction. */
  db: {
    query(sql: string, params?: Json[]): Promise<Record<string, Json>[]>;
    exec(sql: string, params?: Json[]): Promise<{ changes: number }>;
  };
  blobs: { put(base64: string): Promise<{ hash: string; size: number }> };
  http: { fetch(url: string, options?: FetchOptions): Promise<HttpResponse> };
  /** An opaque handle for a connected `server-encrypted` Thing. Core swaps in the real value, never this code. */
  secret: { handle(connection: string): Promise<string> };
  /** Calls a tool of a connected Thing. */
  call(connection: string, tool: string, input?: Json): Promise<Json>;
  /** `device-service` only: calls this Thing's native helper on its device. */
  helper: { call(method: string, params: Json): Promise<Json> };
  event: { emit(name: string, payload: Json): Promise<void> };
}

export interface FetchOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** "manual" answers with the redirect itself. Default "follow". */
  redirect?: "follow" | "manual";
  /** Answers with the body as base64 instead of text. */
  base64?: boolean;
}

/** Header names are lower-case. */
export interface HttpRequest { method: string; path: string; query: Record<string, string>; headers: Record<string, string>; body: string }
export interface HttpResponse { status: number; headers: Record<string, string>; body: string }

export interface Tool { name: string; description: string; input_schema: Json }

export type Size = "small" | "medium" | "large" | "bar";

/** The same parts as the `widget` plugin's LayoutTree. */
export type LayoutTree =
  | { type: "column" | "row"; children: LayoutTree[]; gap?: number }
  | { type: "text"; text: string; style?: "title" | "body" | "caption" | "mono"; color?: string }
  | { type: "badge"; text: string }
  | { type: "button"; title: string; action: string }
  | { type: "row_item"; title: string; subtitle?: string; unread?: boolean; action?: string }
  | { type: "progress"; value: number }
  | { type: "spacer" };

/** `open` is a URL or connection page; `open_thing` opens a connected Thing's screen directly in the Shell. */
export type ActionResult = { open: string } | { open_thing: string } | void;

declare global {
  interface Uint8Array {
    toHex(): string;
    toBase64(options?: { alphabet?: "base64" | "base64url"; omitPadding?: boolean }): string;
  }
  interface Uint8ArrayConstructor {
    fromHex(str: string): Uint8Array<ArrayBuffer>;
    fromBase64(str: string, options?: { alphabet?: "base64" | "base64url"; lastChunkHandling?: "loose" | "strict" | "stop-before-partial" }): Uint8Array<ArrayBuffer>;
  }
}
