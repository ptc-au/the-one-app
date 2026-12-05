// What the model checks of Google Chat and Google Chat App share: the `one` module the runtime gives an app, as far as
// they use it, and an Actor's database, a real SQLite in memory (`bun:sqlite`) with its alarm. Import it before the
// app's server code.
import { plugin } from "bun";
import { Database } from "bun:sqlite";

class RefusedError extends Error {
  override readonly name = "RefusedError";
}
class StatusError extends Error {
  override readonly name = "StatusError";
}
abstract class Actor<E = {}> {
  constructor(protected readonly ctx: unknown, protected readonly env: E) {}
}

const identity = (definition: unknown) => definition;
plugin({
  name: "one",
  setup(build) {
    build.module("one", () => ({
      exports: { Actor, RefusedError, StatusError, defineApp: identity, query: identity, mutation: identity, schedule: identity, onHook: identity, onEvent: identity, webhook: identity },
      loader: "object",
    }));
  },
});

/** An Actor's `ctx.storage`, with the app's `migrations` applied. */
export class SqliteActorStorage {
  readonly sqlite = new Database(":memory:");
  alarmAt: number | null = null;

  constructor(migrations: readonly string[]) {
    for (const migration of migrations) this.sqlite.exec(migration);
  }

  readonly sql = {
    exec: <Row extends Record<string, any> = Record<string, any>>(query: string, ...bindings: any[]) => {
      const rows = this.sqlite.query(query).all(...bindings) as Row[];
      return {
        columnNames: [],
        rowsRead: rows.length,
        rowsWritten: 0,
        toArray: () => rows,
        one: () => rows[0],
        [Symbol.iterator]: () => rows[Symbol.iterator](),
        next: () => ({ done: true as const, value: undefined }),
        raw: function* () {
          for (const row of rows) yield Object.values(row);
        },
      };
    },
    databaseSize: 0,
  };

  transactionSync<T>(fn: () => T): T {
    this.sqlite.exec("begin");
    try {
      const result = fn();
      this.sqlite.exec("commit");
      return result;
    } catch (error) {
      this.sqlite.exec("rollback");
      throw error;
    }
  }

  async getAlarm(): Promise<number | null> {
    return this.alarmAt;
  }
  async setAlarm(at: number | Date): Promise<void> {
    this.alarmAt = typeof at === "number" ? at : at.getTime();
  }
  async deleteAlarm(): Promise<void> {
    this.alarmAt = null;
  }
}
