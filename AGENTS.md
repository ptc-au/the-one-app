# Tohu — Agent Guidelines

Read `PROMPT.md` first. Always write **Tohu** (`tohu.build`, 5-color playdoh blob mark, network-agnostic multi-network app where PTC is just one network and anyone can run their own). Keep the GitHub repo `ptc-au/the-one-app`, bundle IDs, and `one-server`/`one-runner` binary names untouched.

## Toolchain
- **Blood `0.0.30`:** Always use `/home/drevan/.blood/toolchains/v0.0.30/blood` (do not touch `~/.blood/default`, which `the-one-app-v2-old` depends on).
- Check real Blood `0.0.30` APIs before guessing: `/home/drevan/.blood/toolchains/v0.0.30/blood guide <topic>` and `blood map --sig 'pkg.*'`.
- Always run `blood check`, `blood lint`, and `blood test` (including `ONE_PG_URL=...` Postgres tests for `core.store`) on every package you touch before reporting done.

## Code Quality Bar (TigerBeetle / SQLite / Ghostty / Blood `std`)
- **Minimal layers, small readable files, flat control flow.** Keep pure state machines / command decisions sans-I/O and test them deterministically via Blood `needs`/`provide` effects, `std.Log.Sim`, and `pkg/verify`.
- **Zero `unsafe`** outside narrow, audited FFI shims (`wasmi`, OS shells).
- **Use `@sealed`** (`Blood 0.0.29`) on core plugin boundaries and handles.
- **Plain developer English comments only** where a non-obvious *why* exists. Zero comment slop, zero description slop.
- **Pure functionality first:** Implement functional Workspaces, Things, Sharing, and `Private` cutoffs (with inherited `Admin`) cleanly; do not invent premature approval bureaucracy, audit ceremony, or unrequested security gates.

## Git, Branches & Public Repo Hygiene
- **Public repo (`ptc-au/the-one-app`):** Local branch `v2` tracks `origin/v2`. **NEVER** push to `origin/main` and **NEVER** push `v2-old`.
- **Public hygiene:** Keep zero secrets, zero PTC finance details, and zero real staff names in code, tests, docs, or commit messages.
- **Never** add `Co-Authored-By`, `Generated with`, or any attribution lines to commits.
- Work in git worktrees, never leave edits in `main` or `v2` checkouts.
- **Code is cheap:** In blind reviews, if a component is sloppy, tangled, or over-abstracted, recommend deleting and rewriting it from scratch rather than patching on top of slop.
- **Mutual model checks:**
  - Neon reviewers explicitly check Opus 5.6 output for unasked rules/scruples, silent feature downgrades, unrequested opt-in flags defaulting off, and comment slop.
  - Opus 5.6 reviewers explicitly check Neon output for swallowed errors, missed edge cases, and state/concurrency bugs.
