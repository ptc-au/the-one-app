defmodule Explore.MixProject do
  use Mix.Project

  def project do
    [
      app: :explore,
      version: "0.1.0",
      elixir: "~> 1.18",
      deps: deps(),
      description: "A stateless model checker: runs real code through every interleaving of its steps that its environment's assumptions allow.",
      source_url: "https://github.com/ptc-au/the-one-app/tree/main/tooling/explore"
    ]
  end

  # `Explore.Database` runs an app's database in SQLite with exqlite, which a check that uses it installs.
  defp deps, do: [{:exqlite, "~> 0.43", optional: true}]
end
