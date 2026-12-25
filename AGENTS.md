# Building the One App (v2)

Read `DESIGN-SPEC.md` first.

## Hard Rules
- **Never add Co-Authored-By or attribution lines** to any commit.
- **Starting plugins are NOT special**: One Core's Blood source (`core/`) must NEVER hardcode any plugin's name (`browser`, `session`, `agent-board`, `google`, `github`, etc.). Core only knows `workspace`, `thing`, `user`, `group`, `device`, `role` (`viewer < member < editor < admin | none`), `permission`, `server-encrypted`, `e2e-encrypted`, the Thing Registry, hooks, events, and capabilities.
- **Always spell "the One App"** with a lowercase "the".
- **Use Blood `0.0.22`** (`/home/drevan/.blood/bin/blood`). Run `blood guide overview`, `blood guide std`, `blood guide traps`, `blood guide ui`, or `blood map --sig 'pkg.*'` before guessing any Blood API!

## Blood `0.0.22` Quick Rules
- Zero `unsafe` (except inside `core/crypto` FFI boundary with `libsodium` if needed), zero `.copy()` (use `.clone()` or `@derive(Copy)`), zero `let mut` (locals are mutable by default).
- No imports — use full qualified paths (`std.bytes.Bytes`, `bsqlite.Db`, `http.Server`, `ps.run_pure`, `toml.parse`, `ui.View`).
- Leading-dot enum variants: `.Some(x)`, `.None`, `.Ok(x)`, `.Err(e)`.
- No `/* */` comments — use `//` and `///`.
- No `+` on `str` — use `s.push(t)`, `std.bytes.Bytes`, or `"$a$b"` interpolation.
- Explicit visibility: `pub` on exported items/fields, `priv` on internal items/fields.
- Always run `blood check` and `blood test` on your package before finishing!
- Never touch `/home/drevan/the-one-app` (main checkout) or Andre's live `one` CLI/daemon.
