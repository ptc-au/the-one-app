// Checks whether Better Auth's schema matches `schema.ts` and prints any missing SQL statements.
// Run after upgrading Better Auth or changing `options` in `auth.ts`.
import { Database } from "bun:sqlite";
import { getMigrations } from "better-auth/db/migration";
import { INITIAL_STATEMENTS } from "./schema.ts";

Bun.plugin({
  setup(build) {
    build.module("cloudflare:workers", () => ({
      loader: "object",
      exports: { env: { ANDROID_KEYS: [] }, waitUntil: () => {}, WorkerEntrypoint: class {}, DurableObject: class {} },
    }));
  },
});
const { options } = await import("./auth.ts");

const database = new Database(":memory:");
for (const statement of INITIAL_STATEMENTS) database.exec(statement);

const { toBeCreated, toBeAdded, compileMigrations } = await getMigrations(options("http://localhost", "generating", database));
if (!toBeCreated.length && !toBeAdded.length) {
  console.log("Better Auth's tables match schema.ts: nothing to add.");
} else {
  console.log("Add these statements as the next migration in schema.ts:\n");
  console.log((await compileMigrations()).trim());
}
