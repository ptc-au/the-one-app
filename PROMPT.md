# PTC Roam — Project Prompt

Build a standalone, multi-user, multi-device AI workspace and plugin platform for PTC in **Blood `0.0.29+`** (`anomalyco/blood`), merging T3 Code's orchestration/harness model and Pi Roam's hierarchical workspace/plugin architecture into **one** unified system, using Blood's `std` and `pkg` libraries wherever possible (including `pkg/ui` for UI).

## 1. Unified Core & PTC Topology (Simple Functionality First)
- **Single transactional core:** Combine Pi Roam's hierarchical Workspaces, Things, People, Groups, functional Permissions/Sharing (`Private` cutoffs, inheritance, overrides), and live reactive sync with T3 Code's event-sourced command/projection/outbox orchestration in one always-on control-plane store (`sql.pg` / Postgres; `bsqlite` on local clients/nodes). Keep command decisions pure and test deterministically using Blood's `needs`/`provide` effects, `std.Log.Sim`, and `pkg/verify`.
- **Defer security/permission ceremony:** Build **functional** sharing and multi-user workspaces, but do **not** bog the core down early with fussy agent approval gates, granular security middleware, audit-log bureaucracy, or complex vault machinery. Keep the core dead simple and clean first; hardening, Google SSO, audited `crypto.awslc`/`tls.awslc` production security, and org policies layer on cleanly once the core is rock-solid.

## 2. First-Class Multi-Device (Iroh Mesh) & External Coding-Agent Harnesses
- **Enrolled Devices as peer `Device` Things:** Every Mac, Windows PC, Linux host, cloud runner, iPhone, and Android phone enrolls as a first-class `Device` Thing identified by an **Iroh `EndpointId`** (no "This device" single-host assumption, no SSH or Radius dependency).
- **Iroh device transport:** Embed **Iroh** (thin C-ABI Rust `staticlib` linked via Blood `0.0.29` per-target `Ffi.links` and bound through `extern service`) for direct P2P QUIC streams between devices and execution nodes, with a self-hosted PTC `iroh-relay` for automatic NAT/firewall fallback and `network_change()` on mobile/laptop wake. Keep control-plane HTTP/WS on `pkg/http`.
- **Cross-device continuity:** Seamless mid-thread handoff between devices/cloud runners, live presence, and local `bsqlite` read caching for instant launch and offline reads.
- **External harnesses only (no custom LLM inference engine):** Implement T3 Code's `ProviderAdapterV2` + strict ACP adapter model (`std.sys.process`, `pkg/jsonrpc`) to orchestrate external harnesses (Claude Code, Codex, Antigravity, Pi CLI, OpenCode, Cursor, generic ACP Registry) on PTC cloud Linux runners and enrolled staff Mac/Windows devices, with capability-gated fork, rollback, steer, Git worktrees, hidden-ref checkpoints, and `pkg/pty` terminals.
- **Injected MCP surface:** Serve a `pkg/mcp` server per session so every external harness can read and manipulate Workspaces, Things, Devices, Sessions, and installed plugins uniformly.

## 3. Blood Plugin System (Native AOT + `dylib` OTA on Desktop/Android + `wasmi` OTA on iOS)
- **Trusted compiled Blood, no trust gates in core:** Core loads configured/deployed Blood plugins directly; publishing/approval gates live externally. Use `@sealed` traits/services/structs (`Blood 0.0.29`) to keep plugin boundaries crisp.
- **Server plugins:** Compiled native Blood executables run as isolated OS worker processes per plugin (with Blood compile-time `caps`).
- **Portable Blood UI plugin contract:** UI plugins are authored once in Blood (`caps: []`) against a shared `pkg/ui` / `UiNode` + `UiNode.BuiltIn` + headless `ui.Scene` contract supporting Pi Roam-style UI extension registries (`App`, `Pane`, `ToolCard`, `FileViewer`, `MentionType`, `RailSection`, `ComposerPart`, `TitleBarItem`, `SettingsPart`, and replaceable component slots). Platform-specific desktop plugins may opt into native OS FFI by declaring target platforms.
- **Native-when-bundled, OTA-when-newer:**
  - **Bundled revision matches `R` (all 4 platforms):** Runs 100% locally as statically compiled native Blood.
  - **Newer revision `R'` on macOS, Windows, Linux, Android (OTA):** Compiled as native Blood `--emit dylib` (`std.hot`) and hot-loaded locally at native LLVM speed.
  - **Newer revision `R'` on iOS (OTA):** Compiled with `blood build --target wasm32-unknown-unknown --emit cdylib --opt s` and run locally at 60fps in an embedded zero-JIT `wasmi` interpreter (Rust `staticlib`, SIMD + fuel/memory limits + resumable host-trap calls). On the next iOS build, `R'` compiles statically into the iOS `staticlib` and automatically runs as native ARM64 again.

## 4. Native Apps & Anti-Slop Design (macOS, Windows, iOS, Android)
- **One shared Blood UI:** Shared Blood client sync runtime + `pkg/ui` (`pkg/ui/mac`, `pkg/ui/win`, `pkg/ui/ios`, `pkg/ui/android`) inside thin native OS shells only where required (lifecycle, push, Keychain/Keystore, packaging).
- **Visual baseline:** Follow **Pi Roam**'s calm, general-purpose workspace/app UX as the primary desktop shell for all PTC staff; surface coding-specific UI (diffs, worktrees, terminals) only inside coding contexts/panes rather than making the whole app developer-centric. Follow native iOS/Android idioms (thumb-zone composer, native sheets, clean navigation stack) on phones.
- **Mockups & visual verification:** Show 2–3 distinct visual mockups side by side for primary screens and lock one `ui.tokens` scale before writing `pkg/ui` code. Render and visually inspect real screenshots (`--headless-render` / emulators, desktop + phone, dark + light) before calling any UI slice done.
- **Zero slop:** No filler subtitles/descriptions under headings or cards, short plain product text, real items instead of fake stat strips, plain vocabulary (`Workspace`, `Thing`, `Device`, `Session`, `Permissions`, `Private`, `Share`, `Settings`).

## 5. Engineering Quality & Adversarial Vertical-Slice Hill-Climbing
- **Codebase gold standard:** Aim for **TigerBeetle (`TIGER_STYLE`) / SQLite** clarity and simplicity in the core (small readable files, flat control flow, zero unnecessary abstraction layers, sans-I/O state machines, explicit invariants, deterministic simulation tests), **Ghostty** discipline on the shared-core + thin-native-shell boundary, and **Blood's own `std`/`pkg`** idioms (explicit `needs` effects, zero `unsafe` outside narrow FFI shims, zero comment slop — only short plain-English comments where a non-obvious *why* exists).
- **Vertical slices + alternating models:** Build end-to-end vertical slices. Alternate slice components and **blind reviews** between **Claude Opus 5.6 (Medium)** and **Gemini Neon (Medium)** — reviewers inspect only the requirements, code, tests, and rendered output (never the builder's rationale).
- **Code is cheap — rewrite over patch:** Be ruthless about quality. If a blind review finds a slice component is convoluted, bloated, or poorly factored, **delete it and rebuild it cleanly from scratch** applying the lessons learned rather than stacking patches on top of slop.
- **Mutual model checks:**
  - **Neon audits Opus 5.6's code & reviews** specifically for unasked rules, self-imposed ToS/policy/moralizing guardrails, silent feature downgrades, unrequested opt-in flags defaulting off, and stilted comment slop.
  - **Opus 5.6 audits Neon's code** specifically for swallowed errors, skipped edge cases, and subtle state/concurrency bugs.
