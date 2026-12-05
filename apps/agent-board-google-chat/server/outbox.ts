// What Google Chat should hold of an Agent Board message, beside what it does, and the one step that brings them closer:
// plain functions of the outbox's row, with no I/O. Checked in every interleaving: `checks/outbox.ts`.
//
// A row stays in the outbox until Chat holds what Agent Board says: its text (of which Chat holds the first part as
// `sent`), or nothing once Agent Board deleted it. A send of one part says the same request ID every time it's tried,
// so Google makes it once however often it's sent (`chat-create-request-id`, `checks/assumptions.ts`). A row a send was
// ever tried for (`tried`) may be in Chat though its answer never came.

/** Google Chat's limit on a message's text, in characters. */
const LIMIT = 4096;

export interface Row {
  readonly id: string;
  readonly root: string;
  readonly space: string;
  readonly text: string;
  readonly revision: number;
  readonly sent: string | null;
  readonly deleted: boolean;
  readonly tried: boolean;
  readonly attempts: number;
}

export interface Link {
  readonly name: string;
  readonly root: string;
  readonly space: string;
  readonly origin: "board" | "chat";
  readonly revision: number;
  readonly extras: readonly string[];
}

/** Where a reply's thread is in Chat: there, on its way (due at `at`), or nowhere it'll be. */
export type Root = { readonly thread: string } | { readonly wait: number | null } | "failed";

export type Step =
  | { readonly create: readonly string[]; readonly thread: string | null }
  | { readonly edit: string; readonly text: string }
  | { readonly delete: readonly string[] }
  | { readonly wait: number | null }
  | { readonly fail: string }
  | "drop"
  | "done";

export const THREAD_FAILED = "The thread's first message couldn't be sent to Google Chat.";

/**
 * The next step for `row`, given the message's `link` in Chat and, for a reply, where its thread is. A deleted row a
 * send was tried for, and isn't linked, is sent again as it was first: Google answers with the one it made, or makes
 * it, and the next step deletes it.
 */
export function next(row: Row, link: Link | null, root: Root | null): Step {
  if (row.deleted && !link && (!row.tried || root === "failed")) return "drop";
  if (row.deleted && link) return { delete: [link.name, ...link.extras] };
  if (link) {
    const [first] = split(row.text);
    return first === row.sent ? "done" : { edit: link.name, text: first! };
  }
  if (row.id === row.root) return { create: split(row.text), thread: null };
  if (root && typeof root === "object" && "thread" in root) return { create: split(row.text), thread: root.thread };
  if (root && typeof root === "object") return { wait: root.wait };
  return { fail: THREAD_FAILED };
}

/** A message's part `n`'s request ID: the same every time it's tried, so Google makes it once. */
export const requestId = (id: string, n: number) => `${id}-${n}`;

/** Splits `text` over Google Chat's limit, on a newline or a space where there's one in its second half. */
export function split(text: string): string[] {
  const chars = Array.from(text);
  if (chars.length <= LIMIT) return [text];
  const head = chars.slice(0, LIMIT).join("");
  const at = (needle: string) => {
    const i = head.lastIndexOf(needle);
    return i === -1 ? null : Array.from(head.slice(0, i)).length;
  };
  const cut = [at("\n"), at(" ")].find((c) => c !== null && c >= LIMIT / 2) ?? LIMIT;
  const chunk = chars.slice(0, cut).join("").trimEnd();
  const rest = chars.slice(cut).join("").trimStart();
  return rest === "" ? [chunk] : [chunk, ...split(rest)];
}
