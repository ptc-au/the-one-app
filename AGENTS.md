# PTC Roam — Agent Guidelines

Read `PROMPT.md` first.

## Toolchain
- **Blood `0.0.29`:** Always use `/home/drevan/.blood/toolchains/v0.0.29/blood` (do not touch `~/.blood/default`, which `the-one-app-v2` depends on).
- Check real Blood `0.0.29` APIs before guessing: `/home/drevan/.blood/toolchains/v0.0.29/blood guide <topic>` and `blood map --sig 'pkg.*'`.
- Always run `blood check` and `blood test` on every package you touch before reporting done.

## Code Quality Bar (TigerBeetle / SQLite / Ghostty / Blood `std`)
- **Minimal layers, small readable files, flat control flow.** Keep pure state machines / command decisions sans-I/O and test them deterministically via Blood `needs`/`provide` effects, `std.Log.Sim`, and `pkg/verify`.
- **Zero `unsafe`** outside narrow, audited FFI shims (`iroh`, `wasmi`, OS shells).
- **Use `@sealed`** (`Blood 0.0.29`) on core plugin boundaries and handles.
- **Plain developer English comments only** where a non-obvious *why* exists. Zero comment slop, zero description slop.
- **Pure functionality first:** Implement functional Workspaces, Things, Sharing, and `Private` cutoffs cleanly; do not invent premature approval bureaucracy, audit ceremony, or unrequested security gates.

## Git & Process
- **Never** add `Co-Authored-By`, `Generated with`, or any attribution lines to commits.
- Work in git worktrees, never leave edits in `main`.
- **Code is cheap:** In blind reviews, if a component is sloppy, tangled, or over-abstracted, recommend deleting and rewriting it from scratch rather than patching on top of slop.
- **Mutual model checks:**
  - Neon reviewers explicitly check Opus 5.6 output for unasked rules/scruples, silent feature downgrades, unrequested opt-in flags defaulting off, and comment slop.
  - Opus 5.6 reviewers explicitly check Neon output for swallowed errors, missed edge cases, and state/concurrency bugs.
