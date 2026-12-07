// `move.js` is imported two ways: as code, by an Encryption's Durable Object (`takeMove`), and as text with
// `{ type: "text" }`, by `actor.ts`, which gives it to an Actor's Dynamic Worker as a module (the default). Each use
// types as its own.
export function takeMove(
  storage: { sql: SqlStorage; transactionSync<T>(closure: () => T): T; setAlarm(at: number): unknown; deleteAlarm(): unknown },
  message: unknown,
): Promise<Record<string, unknown>>;
/** The database as lines of JSON messages (`move.js`). */
export function dumpMove(storage: { sql: SqlStorage }, alarm: number | null): Promise<ReadableStream<Uint8Array>>;
declare const text: string;
export default text;
