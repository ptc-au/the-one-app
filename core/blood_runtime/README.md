# Things in Blood

A service can be written in Blood, and any service can have a screen in Blood. Core puts the files in this folder around the code, compiles it once and keeps the result in `<data-dir>/blood-cache/`. `example/` has a counter with both, and `counter.blood`, its screen for `ui_host`.

```toml
runtime = "blood"
code = """..."""     # example/app.blood
ui_code = """..."""  # example/screen.blood
```

## The code (`worker/`)

```blood
pub fn tools() -> str { "[]" }

pub fn handle(method: str, input: str, mut ctx: ThingCtx) -> str needs { One } fails { ThingError } {
    ctx.db_query("SELECT 1 AS n")?
}
```

- `tools()` lists the tools as JSON: `[{ name, description, input_schema }]`. It can't use `ctx`.
- `handle` answers every tool and every call from the screen. `input` and the answer are JSON.
- `pub fn http(req: HttpReq, mut ctx: ThingCtx) -> HttpRes needs { One } fails { ThingError }` is optional and answers the Thing's pages.
- `ctx` has `db_query`, `db_exec`, `http_fetch`, `secret`, `connected`, `call` and `log`. Core answers these with the same checks that PsychoScript code gets.
- The code of a Plugin also has `blob_put`, `blob_get` and `blob_delete` for files that it keeps for whoever calls it, which nobody else in the group gets, `asset_get` for a file in its own repo, and `zip_unzip` and `zip_zip`, which also work for `.xlsx`. Files are base64.
- For pictures and PDFs a Plugin has `media_pdf_info`, `media_render_page`, `media_crop`, `media_redact` and `media_join_pdf`. They take the ids of blobs and keep the result as a new blob. The server needs Ghostscript (`gs`) for PDFs.
- `job_enqueue(method, input)` of a Plugin has Core call `method` of the same code in the background, for the same person, once the current call is over. It gets 60 seconds. A job can start one more job, and jobs that wait are lost when the server restarts.
- It runs as a program on the server, so only code that an owner of the network wrote is compiled. Anyone else gets a 403.
- The program stays running for the next call, and stops after 5 minutes without one or when its code changes. It can serve many calls in a row, so keep nothing in it that has to last.

## The screen (`screen/`)

```blood
pub enum Msg { ... }
pub struct App { ... }
pub fn open() -> App { App {} }
impl ui.App<Msg> for App { ... }
```

To call the Thing's code it also has `pub fn App.take_call(mut a: App) -> Option<Call>` and `pub fn answered(a: Answer) -> Msg`. `screen/calls.blood` says how.

- The Desktop app compiles an owner's screen itself. Everywhere else it's WebAssembly at `/things/<id>/blood-ui/`.
- Core needs a `wasm-ld` of LLVM 21 or newer. It finds the one that Rust brings, or set `BLOOD_WASM_LD`.

## As WebAssembly in a sandbox (`wasm/`, `ui_host/`)

`core/wasm_host` runs these without a browser and without a program of their own. Every call gets fresh memory and a limit on time and memory. `wasm/build.sh` compiles them.

```sh
wasm/build.sh server example/app.blood server.wasm
wasm/build.sh ui example/counter.blood screen.wasm
```

- A `server.wasm` has the same code as `worker/`, unchanged: `tools`, `handle` and `http`. Two more are optional. `pub fn init(mut ctx: ThingCtx) needs { One } fails { ThingError }` runs once for each new revision, and `health`, which looks the same, runs after it. When either fails, the old revision stays.
- A `ui_host` screen has no layout, fonts or canvas in it. It returns a tree of `UiNode`s, and the app draws them. `ui_host/protocol.blood` has the nodes and events, and `ui_host/host.blood` says which functions a screen has.
- The host keeps a screen's state between events, so keep nothing in globals.
- While a background job runs, a screen can have the optional `pub fn poll_ms(s: State) -> u32` give more than 0. The app then sends a `Press` with the id `__poll` after that many milliseconds, and `on` can ask for the latest data.

Core looks for the compiler in `ONE_BLOOD_BIN`, for this folder in `ONE_BLOOD_RUNTIME`, and for the UI packages in `ONE_PKG`. Without those it uses `~/.blood/bin/blood` and the folders beside `one-v2` or in this repo.
