// A `.wasm` file an app imports is its compiled `WebAssembly.Module`, as Workers' bundler gives it.
declare module "*.wasm" {
  const module: WebAssembly.Module;
  export default module;
}
