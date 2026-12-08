---
name: agent-files
description: Read when checking or troubleshooting how agent instructions (AGENTS.md, CLAUDE.md) and skill folders are synced to computers and servers on this network.
---

# Agent Files

Agent Files is a system app that runs on each connected computer and server (macOS, Linux, and Windows, including headless `one serve run` daemons) to keep agent-tool instructions and skill folders in sync with the network and any app exposing an `agent_files` hook.

## Tools

- `agent-files_status`: shows the live sync state (`active`, `lastSyncAt`, `lastTickAt`, `ticks`, `lastWritten`, `leftAlone`, `errors`) on connected computers and servers, or on one named `device`.

## How it works

- Pushes automatically from the network whenever a computer or server connects, an app is deployed or updated, an app's library membership changes, or an app with an `agent_files` hook mutates (no network polling).
- Rewrites from its in-memory bundle every 60 seconds on the device so a deleted file or skill folder comes back within a minute.
- Never overwrites a file edited on the device or a skill folder without its owner's mark file, and reports each left-alone path once.
- Never creates a folder for an agent tool that is not installed on the device.
- Scoped strictly to agent-tool config folders (`~/.agents`, `$CLAUDE_CONFIG_DIR`, `$CODEX_HOME`, `~/.config/opencode`, `~/.config/amp`, `~/.fx`, `~/.gemini`) and gated on system app approval in Settings.
