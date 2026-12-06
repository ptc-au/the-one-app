# Prior art

External tools, libraries and systems worth knowing before designing or building anything, so we don't rebuild what
exists or re-evaluate what's already been weighed. Keep this agnostic to our codebase: what exists in the outside
world, its strengths and its limits, not our own files or choices. Everything is as of November–December 2026, from
reading unless noted as measured.

## Databases, storage and sync

- **celld** (celld.dev, Deno, Apache-2.0, v0.6.2, beta): runs a Cloudflare Workers application (including Durable
  Objects) on your own machines. Each cell is a SQLite database shipped to an S3-compatible bucket in Litestream's
  format. One node serves a cell at a time, claimed by a conditional write of a small record to the bucket; each turn
  as writer ships to its own numbered folder, and a write is confirmed only while the record still names that node.
  Limits: one application per fleet, unencrypted traffic between nodes, no Windows, clients only query a node, and
  upgrades require stopping every node. Its ideas are being merged into open-source workerd.
- **Litestream**: ships a SQLite database's WAL to an object bucket. One writer, no failover, and no conditional check
  before an upload, so by itself it does not fence a server that lost its lease.
- **Conditional writes on object storage**: Amazon S3, Cloudflare R2, Tigris, Google Cloud Storage and Azure Blob
  support `If-Match` / `If-None-Match`. Backblaze B2, Hetzner and DigitalOcean Spaces do not (per celld's tests).
- **Durable Objects (Cloudflare)**: single-threaded actors with transactional SQLite storage and alarms. Data lives
  inside Cloudflare and cannot be moved out to your own machine as raw files.
- **Cloudflare D1**: serverless SQLite on Cloudflare. No change feed, and per-user/per-group multi-tenancy fits it
  poorly.
- **Cloudflare Basin Pipelines & Basin Catalog (Apache Iceberg on R2)**: managed streaming ingestion into R2 as
  Parquet or Iceberg tables, with automatic batching, compaction and snapshot expiration.
- **Turso / sqld**: single primary with replicas forwarding writes; multi-writer preview on one machine. Not
  multi-server writing to one database.
- **CouchDB**: multi-master replication with document conflicts, not SQL. **rqlite**: Raft-replicated SQLite, requires
  a three-node quorum.
- **Willow, Earthstar, iroh-willow**: last-write-wins by writer-set clocks, no conditional write-if-absent, unreleased
  or archived. **iroh-blobs / iroh-docs**: blob sync between peers, not a database.
- **Jazz**: encrypted CRDT design was frozen; Jazz 2 stores rows on a trusted server.
- **TanStack DB**: client-side reactive store fed by plain requests, with live queries, optimistic updates, SQLite
  persistence (browsers/Tauri) and offline mutation queuing.
- **redb vs. SQLite for local multi-process client cache**: redb allows only one process at a time
  (`DatabaseAlreadyOpen`). SQLite allows multiple processes, but holding a file lock in an iOS App Group gets the app
  killed on suspend (`0xdead10cc`). Atomic whole-file write-and-rename avoids both.
- **DuckDB for OTLP telemetry**: reads OTLP protobuf (via `otlp` extension) and Parquet/Iceberg straight from object
  storage. Measured: 200,000 spans (13.6 MB) in 157 ms.
- **restic and kopia**: content-addressed backup tools for local filesystems into their own encrypted repositories.
  Require bucket credentials or mounted filesystems and their own repository passwords.

## Permissions and identity

- **Zanzibar**: Google's relation-tuple authorization model (`object#relation@subject`). SpiceDB and OpenFGA are
  standalone services implementing it.
- **Better Auth** (1.7): TypeScript auth library supporting passkeys (WebAuthn + PRF) and an MCP-compatible OAuth
  provider, runnable on Cloudflare Workers + D1. Its OAuth provider ties an authorization code to the approving browser
  session. Its client ID metadata document support expects pinned DNS fetches, which Workers' `fetch` cannot do, so
  dynamic client registration is used instead.

## Networking and sandboxing

- **iroh**: peer-to-peer QUIC networking addressed by Ed25519 public key, direct over LAN/NAT traversal where possible
  and falling back to a relay (`iroh-relay`).
- **Elixir WebRTC**: allows browsers to reach a peer directly, but key-based addressing is custom, its relay cannot be
  a Cloudflare Worker, first connection is slower, and large transfers over data channels are weak.
- **bubblewrap (`bwrap`)**: lightweight unprivileged Linux namespace sandbox (`--unshare-all`, `--die-with-parent`), no
  daemon required.
- **Podman**: rootless Linux containers with `--format json` CLI output. Its Docker-compatible REST API requires
  enabling `podman.socket` (disabled by default on Ubuntu) and adds tar/multiplexed-stream boilerplate for `exec`,
  `cp` and `build`.

## Server JS runtimes

- **V8 (`deno_core` / `rusty_v8`)**: fast JIT, full Web APIs, explicit isolate termination (`TerminateExecution`) and
  near-heap-limit callbacks.
- **QuickJS-NG (`rquickjs`)**: tiny footprint and fast startup, strict per-isolate memory limits, no built-in Web APIs.
- **workerd**: Cloudflare's open-source Workers runtime; runs as a separate process, with dynamic code loading behind
  experimental flags and IPC per database call.
- **Wasm components**: language-agnostic, heavier path for JS and requires compilation.
- **Process-per-app**: any language/package, ~20–60 MB RAM overhead per process.
- **AWS LLRT modules** (Apache-2.0, on `rquickjs`): WinterTC Minimum Common API (URL, encoding, crypto, Blob, streams,
  DOMException, structuredClone). Its `Event`/`EventTarget`/`AbortSignal` omit `target`, `preventDefault` and
  `handleEvent`; its `Intl` is minimal en-US only.
- **FormatJS Intl polyfills vs. ICU4X 2.4** (measured in QuickJS): FormatJS took 45 ms to load bytecode + 89 ms per
  locale per sandbox start (130 MB raw CLDR data). ICU4X builds formatters in <0.1 ms (~8.5 MB binary for all locales,
  small for English-only baked data; lacks `DisplayNames`, number ranges and plural ranges).

## UI, rendering and native clients

- **Tauri**: cross-platform desktop and mobile shell using system web views.
- **Expo**: mobile-only (iOS/Android) with OTA updates; no desktop support.
- **Lynx (ByteDance)**: native mobile views driven by JS; measured 35% faster cold start and 1/5 memory vs. Android
  WebView.
- **Blitz**: HTML/CSS renderer in Rust.
- **Asuka** (`egoist/asuka`, MIT): compiled Go apps with platform-native widgets; cannot load dynamic app entrypoints
  at runtime.
- **GPUI** (Zed, Apache-2.0): Rust GPU-accelerated UI scene, WGSL shaders, glyph atlas, wgpu renderer and desktop
  windowing/input. (Zed's `editor` crate is GPL-3.0.)
- **Parley** (Linebender): cross-platform text layout (with `fontique` for fonts and `swash` for rasterization).
  Measured against DOM line breaks: 344 of 347 strings matched within 0.42 px across Linux, Windows and macOS, whereas
  Core Text broke 39 differently.
- **Taffy**: Rust Flexbox/Grid layout engine.
- **wgpu**: single Rust GPU backend across Vulkan (Linux/Android), Metal (macOS/iOS), Direct3D 12 (Windows) and
  WebGPU/WebGL2 (WASM).
- **Rune** (`anomalyco/rune`, MIT): Rust UI renderer with strong text editing (cursor, selection, bidi, undo, IME) and
  inspector design. Weak IME on Windows/Linux as of Nov 2026 and does not accept PRs; worth watching as a future
  drop-in renderer.
- **Flutter embedder, text input & iOS semantics** (BSD-3): mature platform bridges for Android (`InputConnection`,
  autofill), macOS/iOS (`FlutterTextInputPlugin`, `SemanticsObject` for VoiceOver) and Windows (IMM32
  `TextInputManager`).
- **AccessKit**: cross-platform accessibility tree for custom renderers (macOS, Windows, Linux, Android; no iOS
  adapter).
- **tao vs. winit on iOS**: `winit`'s UIKit backend insists on calling `UIApplicationMain` itself, whereas `tao`
  integrates with an existing UIKit event loop.
- **React Native JSI / Fabric** (measured in QuickJS, 11,000 mutations): direct host function calls took 1.05 ms vs.
  1.5 ms for a typed-array command buffer and 8.4 ms for JSON batches.
- **Vercel UI SDK** (`@ui-sdk`, Apache-2.0): headless behavior primitives (popups, selection, keyboard, focus) for
  Solid/React/Vue/Svelte; its DOM bindings need adapting for non-DOM renderers.
- **Ark UI / Zag**: Ark `6.0.0-next.0` still imports `solid-js/web` (removed in Solid 2.0), and Zag's machines depend
  on the DOM.

## App systems and agent tool protocols

- **Executor** (`UsefulSoftwareCo/executor`, MIT): agent app platform exposing all apps through compact meta-tools
  (`skills`, `search`, `describe`, `call`, `execute`, `resume`), ranking tools by path/description/labels/inputs,
  lifting binary media into content blocks, and supporting scoped MCP endpoints and tool-level approval rules.
- **Official MCP SDKs (`rmcp`, `@modelcontextprotocol/sdk`)**: terminate sessions and decode/re-encode every message
  into typed structs, which adds friction when an intermediary only needs to forward JSON-RPC frames and pass `_meta`
  through.
- **Nuxt modules (Nuxt 4)**: core and user modules share one list; Nuxt 4.1 added explicit dependency resolution; hooks
  mutate in registration order with no veto.
- **OpenCode apps v2 (`@opencode/app`)**: separates registration, mutating hooks and read-only events, with stable IDs
  and per-app storage.
- **DeepSeek Harness (`dsh` / Cordis)**: key-based service lookup (request a capability key, not a specific app) and
  explicit hook contracts (observe, mutate, validate).

## System services, git and release tooling

- **`service-manager` crate (0.11.0)**: on Windows only supports admin-level `sc.exe`/WinSW (no user-session scheduled
  tasks); on macOS uses deprecated `launchctl load` instead of `bootstrap gui/<uid>`.
- **`git http-backend` / `gix`**: `git http-backend` handles fetch/protocol v2; `gix` is a git client with no
  `receive-pack` server.
- **`cargo-dist` (dist)**: builds Rust binaries on GitHub Actions runners on tag push and publishes to GitHub Releases;
  geared toward standard single-binary CLIs rather than multi-part signed network updates or local cached builds.
- **`tauri-action` & Tauri updater**: publishes `latest.json` to a repo's GitHub Releases for direct client updates,
  rather than per-network signed update channels.
- **Public Suffix List**: `public_suffix_list`, `domainatrex` and `public_sufx` bundle both ICANN and private sections
  together without an ICANN-only mode (relevant when `googleapis.com` should be treated as a registrable domain).
