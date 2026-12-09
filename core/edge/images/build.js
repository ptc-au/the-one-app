// Builds the crate that makes the pictures (`core/images`) as WebAssembly, bound to its JS by wasm-bindgen, into this
// folder, where `worker.ts` imports them. Cargo's build is kept by what it's built from (`tooling/cached-build`).
import { $ } from "bun"
import { fileURLToPath } from "node:url"

const here = fileURLToPath(new URL(".", import.meta.url))
const root = fileURLToPath(new URL("../../../", import.meta.url))
const compiled = (await $`${root}/tooling/cached-build ${root}/core/images --target wasm32-unknown-unknown --profile web`.quiet().text()).trim()
await $`wasm-bindgen --target web --out-dir ${here} ${compiled}`.quiet()
