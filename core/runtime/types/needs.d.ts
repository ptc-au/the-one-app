// What an app's code for the runtime (`core/runtime`) is handed. A process is its state and a step function:
// `step(state, msg, needs)` returns its next state, or a promise of it. State and messages are plain data, as
// structured clone copies them; every effect is a need.

/** Data a process keeps or sends: what structured clone copies, without functions, classes or symbols. */
export type Plain = null | boolean | number | bigint | string | readonly Plain[] | { readonly [key: string]: Plain | undefined };

export type Pid = number;

export interface Needs {
  send(to: Pid, msg: Plain): void;
  self(): Pid;
  spawn(app: string): Pid;
  /** Nanoseconds since the Unix epoch. */
  time(): bigint;
  /** Milliseconds since the Unix epoch, as Date.now. */
  now(): number;
  random(): number;
  /** The app's database, as the database app gives it: SQLite. */
  db: {
    /**
     * Runs `fun` in a transaction, first running each statement of `schema` the database hasn't (add statements to its
     * end to change the tables). What `fun` writes is kept all together, or none of it if it throws.
     */
    transaction<T>(schema: readonly string[], fun: (db: Database) => T): Promise<T>;
  };
  /** A table every process reads, on any thread. */
  table: {
    get<T extends Plain>(table: string, key: string): T | null;
    put(table: string, key: string, value: Plain): null;
  };
  sleep(ms: number): Promise<null>;
  /** A compiled WebAssembly module of the app's, by its path. */
  wasm(path: string): WebAssembly.Module;
}

export interface Database {
  /** One SQL statement with a `?` for each value: its rows, each from a column's name to its value. */
  query<Row extends { [column: string]: Plain } = { [column: string]: Plain }>(sql: string, values?: readonly (string | number | boolean | null)[]): Row[];
}

export type Step<S extends Plain, M extends Plain> = (state: S, msg: M, needs: Needs) => S | Promise<S>;
