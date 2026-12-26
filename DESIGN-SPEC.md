# the One App (v2) — Direction & Architecture

An open-source, self-hosted personal & org OS (`one`) built in **Blood `0.0.22`** + **Blood PsychoScript**, uniting:
- **Native Blood `pkg/ui` Shell** + **lazy Chromium (CEF) built-in browser** (`WKWebView` on iOS)
- **Workspaces & Things** (Pi Roam's permission/inheritance spine, used as a context graph of pointers/connections + native Things)
- **Uniform Plugin System** (OpenCode V2 `plugin.toml` + PsychoScript `setup(ctx)` + Thing Registry + transform/runtime hooks — starting plugins are NOT special)
- **Multi-Device E2E `DeviceLink`** (signed turns, skills, schedules, and updates so a compromised server cannot command staff laptops)
- **Multi-Provider AI Threads** (T3 Code's pluggable CLI/ACP drivers + Cloudflare OS's single-RPC & Gatekeeper confinement)

## Target & Deployment
- **Scale**: Personal (1), family (2–10), PTC (~200 staff design goal), scaling later to CCCI (16,000); public open-source repo.
- **Production**: Single self-hosted Blood binary per network (`one`), behind Cloudflare for TLS/edge (never exposed directly).
- **Overnight target**: Fresh `v2` branch (starting with a reset commit) in a dedicated git worktree of `/home/drevan/the-one-app` (`main` untouched, local only until review). Server + Linux device daemon + `pkg/ui` Shell live on `:8780` (`~/.local/share/one-v2`, live `one` untouched), reachable locally + via Tailscale; macOS binary + 4 Apple Swift helpers compiled & E2E `DeviceLink` smoke-tested quietly on `Andre's MacBook Air (2)`.

## 1. One Core (Irreducible Kernel: B / J / K / O)
Something lives in One Core *only* if it is **B**ootstrap (before plugins load), **J**udge (enforces plugin permissions), **K**eys (holds keys/plaintext), or **O**ne owner (single window/process/engine):
1. **Tree**: `workspace`, `user`, `group`, `device`, `thing` record, Thing-to-Thing connections, history, soft delete.
2. **Permissions**: `viewer < member < editor < admin` (+ `none`), `Private` cutoffs, grants, capped actors (agents `editor` in their own thread, capped at `member` above), audit log.
3. **Registries**: Thing Registry, transform & runtime hooks (plugins may narrow/veto, never grant; cannot hook grants/sealing/sign-in), events, typed contracts, tool catalog.
4. **Code host**: Blood PsychoScript VM (`caps: []`), `plugin.toml` loader, signature checks, `reload()`/`dispose()`, `PSB1` snapshots, persisted jobs/timers.
5. **Storage**: Tree DB (`bsqlite`), per-plugin/Thing SQLite files, content-addressed blobs, backup & restore.
6. **Encryption & core encrypted types**: Audited crypto & TLS via FFI (`libsodium` / Rust crypto crate — NOT Blood's unaudited `std.crypto`), device keys, key wraps, OAuth flow, `request_secret`, secret handle redaction (`ps.Secrets`), and the two core encrypted Thing types (no `vault` plugin):
   - `server-encrypted`: generic typed server-encrypted building block (OAuth accounts, API keys, webhooks); substituted *only* inside One Core's own `http.fetch` after verifying **per-connection host + path allow-rules** (including on redirects; built-in PsychoScript `fetch` disabled).
   - `e2e-encrypted`: generic typed zero-knowledge building block (logins, recovery keys, device grants, synced browser cookies, private files/notes); server stores ciphertext only.
7. **Sign-in**: Passkeys + invite links (personal/family) + Google/Okta OIDC (PTC/orgs); signing in never enrolls a device for E2E/device access (requires existing device, PRF passkey, or recovery key).
8. **Transport**: HTTP front door, client sync, Core `http.fetch`, E2E `DeviceLink` (blind relay on server, signature verifier on device), and tool catalog served as UI RPC, `one` CLI, and `/mcp`.
9. **Device host**: Enforces owner-signed / trusted-publisher signatures on **every** tool call, thread turn, approval, scheduled prompt, `agents-md`, `agent-skill`, and device code; device running a thread orders and signs its own transcript (server mirrors a copy; web client asks a native device to sign/unlock E2E). Owns process, PTY, file, and native-helper launching.
10. **Shell (`Blood pkg/ui`)**: Native GPU UI on macOS, Linux, Windows, iOS, Android, and Web (Wasm) — zero Electron at startup, always-on macOS menu bar / Windows tray presence, `LayoutTree` renderer, `WidgetKit` / Share Sheet / APNs / Keychain bridges, lazy **CEF Chromium engine** process (`WKWebView` on iOS), and trusted Core screens (sign-in, Share, Devices, Plugins, `request_secret`, grant approval).

## 2. Plugin vs. Thing Test
1. Does it add a new Thing type, a shell surface, a `ThreadDriver`, or a Core hook? **If no → it's a Thing.**
2. If yes → **only that piece is a plugin**; everything left over is a Thing.
3. Needing a secret, tools, a page, a webhook, a schedule, a widget, or a native helper is **never** a reason to be a plugin.

## 3. Starting Plugins (21, Flat List, Max Dependency Depth = 1)
All starting plugins use the exact same public Plugin API (nothing hardcoded in One Core):
- **Needs only One Core (15):**
  - `file` (`file`, `folder`, viewers, share-sheet target; agents read and write a workspace's files through the MCP tools `file_read` and `file_write`, never as files on the device's disk)
  - `database` (`database` SQLite Thing, table inspector)
  - `link` (`link` URL pointer Thing)
  - `server-service` (`server-service` PsychoScript Thing: internal HTTP pages + single typed RPC + durable `PSB1` snapshots + `source` git URL/version/signer)
  - `device` (`device` Thing: Core makes one for each enrolled computer, with the same id, so it can live in a workspace, be linked and be inherited by the workspaces below; its keys, status and owner approval stay in Core's `devices` table, never in the Thing)
  - `device-service` (`device-service` Thing running on a linked `device`: PsychoScript + signed native helpers/Wasm + `source`)
  - `widget` (`widget` declarative `LayoutTree` + `onAction` rendered in `pkg/ui`, menu bar/tray, iOS `WidgetKit` + `source`)
  - `browser` (tabs, address bar, `browser-profile` with extensions/1Password & Core-sealed CDP `e2e-encrypted` cookies, plus permission-gated agent browser actions `snapshot`, `click`, `fill`, `console`, `network`, `screenshot` — never raw CDP)
  - `notifications` (inbox surface, `notify.before` hook)
  - `terminal` (`terminal` PTY Thing on a device)
  - `repo` (minimal git checkout pointer on a device, git worktree per thread, basic diff — PRs live in the real browser!)
  - `mcp-server` (`mcp-server` HTTP/stdio Thing adding external tools to the catalog)
  - `thread` (`thread` leaf workspace, a conversation with an agent, `ThreadDriver` contract, `thread.carry` transform, `thread_handoff`; no `delegate_task` until Core supports plugin-triggered subagents)
  - `agents-md` (cascading `AGENTS.md`; the device running a thread reads it, checks its signature and gives it to the agent, with no `thread` hook)
  - `agent-skill` (`.agents/skills/<name>/SKILL.md`, read and checked by the device the same way)
- **Needs `thread` (6):**
  - `schedule` (`schedule` Thing for owner-signed scheduled prompts)
  - `claude-code`, `antigravity`, `codex`, `opencode`, `acp` (one `ThreadDriver` each, running on enrolled devices)

## 4. Apps & Connectors Built as Pure Things (Zero Plugins)
- **Agent Board**: `server-service` + `database` + `widget` (+ `one import-v1` importing v1 `principles`, `notes`, `AGENTS.md`, skills).
- **Google (Gmail, Calendar, Drive)**: 1 shared `server-encrypted` (`oauth2`) + 3 `server-service`s + `link`s to real Google web pages + `widget`s (per-connection host+path rules isolate Calendar from Drive).
- **GitHub**: `server-encrypted` + `server-service` (PR/check tools, webhook HMAC via `ps.Secrets`) + `link`s to real GitHub repos/PRs.
- **Apple (macOS)**: 4 separate `device-service` Things (`apple-reminders`, `apple-calendar`, `apple-contacts`, `imessage`), each with its own tiny signed Swift helper so macOS grants each permission separately and **only `one-imessage` ever gets Full Disk Access** (never the One App itself).
- **Linear, Notion, etc.**: `mcp-server` + `link` (zero custom code).

## Future (Post-v1)
- Swappable `home` launcher surface (rethink once One Core + workspaces are running).
- Full `blueprint` copy-on-write forking (v1 only includes `source` on services/widgets + creating a set of Things from a git folder so 200 PTC staff share Gmail/app updates cleanly).
- 16,000-user org scale (CCCI) behind the storage interface; WhatsApp, Messenger, Computer Use as external Things/plugins.
