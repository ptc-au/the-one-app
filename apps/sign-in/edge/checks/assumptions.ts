// What signing in relies on from outside its own code, each with the doc that states it. The model checker's
// environment keeps to these and nothing more (`tooling/explore/d1.ts`, `explore.ts`, the scenarios in `qr.ts`);
// anything not here is the environment's nondeterministic choice, and the code has to be right without it.

export type Assumption = {
  id: string;
  /** What the doc says, in our words. */
  says: string;
  doc: string;
  /** What the environment may then not do. */
  rulesOut: string;
};

export const assumptions: Assumption[] = [
  {
    id: "sqlite-statement",
    says: "A statement runs in a transaction of its own, committed when it finishes.",
    doc: "https://www.sqlite.org/lang_transaction.html",
    rulesOut: "another request's statement landing partway through one of ours: a conditional UPDATE … RETURNING or DELETE … RETURNING is one step",
  },
  {
    id: "d1-primary",
    says: "Without the Sessions API every query runs on the primary database, and every write goes to it.",
    doc: "https://developers.cloudflare.com/d1/best-practices/read-replication/",
    rulesOut: "a read that misses a write made before it",
  },
  {
    id: "d1-changes",
    says: "A statement's `meta.changes` is the number of changes it made to the database.",
    doc: "https://developers.cloudflare.com/d1/worker-api/return-object/",
    rulesOut: "a delete or update that changed a row saying it changed none, which Better Auth's `deleteMany` passes on",
  },
  {
    id: "d1-batch",
    says: "A batch is one SQL transaction: if a statement fails, the whole batch is rolled back.",
    doc: "https://developers.cloudflare.com/d1/worker-api/d1-database/#batch",
    rulesOut: "another statement between a batch's statements",
  },
  {
    id: "d1-foreign-keys",
    says: "D1 enforces foreign key constraints in every query by default.",
    doc: "https://developers.cloudflare.com/d1/sql-api/foreign-keys/",
    rulesOut: "a row naming a user that isn't there",
  },
  {
    id: "workers-time",
    says: "A Worker's Date.now() moves only after I/O.",
    doc: "https://developers.cloudflare.com/workers/runtime-apis/performance/",
    rulesOut: "the time moving between two lines with no statement between them",
  },
  {
    id: "webauthn-prf",
    says: "A passkey's PRF results come only if any: outputs may not be available, as at registration.",
    doc: "https://w3c.github.io/webauthn/#prf-extension",
    rulesOut: "nothing: it's an assumption we can't make, so a passkey without PRF must still sign in",
  },
  {
    id: "better-auth-conditional",
    says:
      "Better Auth 1.7.25's adapter on D1 makes `incrementOne` one UPDATE … RETURNING with every condition, `consumeOne` one " +
      "DELETE … RETURNING, and `deleteMany` say how many rows it deleted. Its docs don't say so, and its lock around using " +
      "up a code is per isolate: the first scenario in `qr.ts` fails if any of this changes.",
    doc: "apps/sign-in/edge/node_modules/@better-auth/kysely-adapter/dist/index.mjs",
    rulesOut: "two requests both changing one row by a condition only one of them should meet",
  },
  {
    id: "d1-bound-only",
    says:
      "A D1 database is reached only through the binding of a Worker it's bound to, or through Cloudflare's API with a token " +
      "of the account's. So the edge's tables (who owns the network, its servers, people's devices and passkeys) change only " +
      "by what the edge's own code does, where no server holds a token that edits D1 or deploys the edge: a server that " +
      "deploys it (`deploys_edge`, `CLOUDFLARE_API_TOKEN`) can change them, so `owners.ts` holds only of the others.",
    doc: "https://developers.cloudflare.com/d1/worker-api/",
    rulesOut: "a server, even one holding the bucket's keys, writing the edge's `owner` or `server` table, as `owners.ts` lets it write the bucket",
  },
];

/** What the environment may do that no assumption rules out, which every scenario lets it. */
export const freeMoves = [
  // RFC 8628 has a device poll again and again, and says nothing of one poll waiting for the last, or of an answer that never arrives.
  { move: "a poll arriving twice at once, or its answer lost", doc: "https://www.rfc-editor.org/rfc/rfc8628#section-3.5" },
  // Work a Worker didn't hand to waitUntil can be cancelled as the invocation ends: a client that goes stops the request partway.
  { move: "a request stopped between two statements", doc: "https://developers.cloudflare.com/workers/runtime-apis/context/" },
  { move: "statements of requests at once, in any order", doc: "https://developers.cloudflare.com/d1/best-practices/read-replication/" },
  { move: "any time passing between two statements", doc: "https://developers.cloudflare.com/workers/runtime-apis/performance/" },
];
