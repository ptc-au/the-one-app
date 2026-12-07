// The part of Node's `node:async_hooks` that Workers give with `nodejs_als` (`traced.ts`), which
// `@cloudflare/workers-types` doesn't declare: https://developers.cloudflare.com/workers/runtime-apis/nodejs/asynclocalstorage/
declare module "node:async_hooks" {
  export class AsyncLocalStorage<T> {
    run<R>(store: T, callback: () => R): R;
    getStore(): T | undefined;
    static bind<F extends (...args: never[]) => unknown>(fn: F): F;
  }
}
