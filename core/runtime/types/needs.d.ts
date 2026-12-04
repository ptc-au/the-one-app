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
  kv: {
    get<T extends Plain>(key: string): Promise<T | null>;
    put(key: string, value: Plain): Promise<null>;
    delete(key: string): Promise<null>;
    list<T extends Plain>(prefix: string): Promise<[string, T][]>;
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

export type Step<S extends Plain, M extends Plain> = (state: S, msg: M, needs: Needs) => S | Promise<S>;
