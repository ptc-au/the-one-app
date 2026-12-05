// The images app's raster code, run off the scheduler's threads (see "Heavy work" in `core/runtime/SKILL.md`): the
// WebAssembly built from `../raster`, with a message in for each call and the answer, or why not, back.
import raster from "./raster.wasm";

interface Exports {
  readonly memory: WebAssembly.Memory;
  alloc(len: number): number;
  dealloc(ptr: number, len: number): void;
  render(file: number, fileLen: number, options: number, optionsLen: number): number;
  pdf(file: number, fileLen: number): number;
  result_ptr(): number;
  result_len(): number;
  result_width(): number;
  result_height(): number;
}

export type Request =
  | { readonly call: "render"; readonly file: Uint8Array; readonly options: object }
  | { readonly call: "pdf"; readonly file: Uint8Array };

export type Answer =
  | { readonly ok: true; readonly data: Uint8Array; readonly width: number; readonly height: number }
  | { readonly ok: false; readonly why: string };

const wasm = new WebAssembly.Instance(raster, {}).exports as unknown as Exports;

// Room in the module's memory holding `bytes`, given back once `use` has run.
function copied<T>(bytes: Uint8Array, use: (ptr: number, len: number) => T): T {
  const ptr = wasm.alloc(bytes.length);
  new Uint8Array(wasm.memory.buffer, ptr, bytes.length).set(bytes);
  try {
    return use(ptr, bytes.length);
  } finally {
    wasm.dealloc(ptr, bytes.length);
  }
}

function answer(request: Request): Answer {
  const failed =
    request.call === "render"
      ? copied(request.file, (file, fileLen) =>
          copied(new TextEncoder().encode(JSON.stringify(request.options)), (options, optionsLen) =>
            wasm.render(file, fileLen, options, optionsLen),
          ),
        )
      : copied(request.file, (file, fileLen) => wasm.pdf(file, fileLen));
  const data = new Uint8Array(wasm.memory.buffer, wasm.result_ptr(), wasm.result_len()).slice();
  return failed
    ? { ok: false, why: new TextDecoder().decode(data) }
    : { ok: true, data, width: wasm.result_width(), height: wasm.result_height() };
}

self.onmessage = (event: MessageEvent<Request>) => {
  self.postMessage(answer(event.data));
};
