// Minimal AsyncLocalStorage declaration for Workers `nodejs_als` compatibility flag.
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
    static bind<F extends (...args: never[]) => unknown>(fn: F): F;
  }
}
