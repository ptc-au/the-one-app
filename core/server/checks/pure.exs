# One Core's modules that say they're pure (`@moduledoc pure: true`) do no I/O themselves: `elixir
# core/server/checks/pure.exs`, as `Explore.require/2` reads it from each one's calls. A module of core's that holds
# decisions as step functions is added here when it's marked.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}])

Explore.require(
  root,
  ~w(core/server/lib/one_core/json.ex core/server/lib/one_core/protocol.ex core/server/lib/one_core/tools/definitions.ex core/server/lib/one_core/code_mode/run.ex
     core/server/lib/one_core/server/runs.ex core/server/priv/sandbox/manifest.ex)
)
