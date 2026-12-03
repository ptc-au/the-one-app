defmodule OneCore.Apps.Visible do
  @moduledoc """
  The apps someone can see, which with no installs are what runs for them: every app whose git repo is one of this
  network's that they may see (`Deploy.repo/1`), and every app from elsewhere (GitHub, another network) that's
  theirs, a group's they're in, or the network's, as an owner added it.

  While what runs for someone is still what's installed for them (`OneCore.Apps.Installed`), `compare/2` says, once
  per server for each subject asked for, where the two differ, so the switch to this is seen before it's made.
  """
  require Logger
  alias OneCore.{Cache, Hooks, User}
  alias OneCore.Apps.{Deploy, Listings, Store}

  @doc "The artifacts of the apps `who`, a user, a group or the network, can see, of `listings` (`Listings.latest/0`)."
  def artifacts(who, listings \\ Listings.latest()) do
    for {artifact, listing} <- listings, sees?(who, artifact, listing["from"]), into: MapSet.new(), do: artifact
  end

  defp sees?(who, artifact, from) do
    case Deploy.repo(from) do
      nil -> whose?(who, Store.whose(artifact))
      repo -> Hooks.validate("reach", %{"who" => who, "relation" => "viewer", "artifact" => repo}, {who, who}) == :ok
    end
  end

  # An app from elsewhere is seen by whoever it's for: the network's by everyone, a group's by its members.
  defp whose?(_who, "network"), do: true
  defp whose?(who, who), do: true

  defp whose?("users/" <> _ = who, "groups/" <> _ = group),
    do: Hooks.validate("reach", %{"who" => who, "relation" => "member", "artifact" => group}, {who, who}) == :ok

  defp whose?(_who, _whose), do: false

  @doc """
  Says, in the network's telemetry, where the apps `who` can see differ from `running`, the artifacts of what runs
  for them now: once per server for each `who`, in the background.
  """
  def compare(who, running) do
    if User.owner(who), do: Cache.fetch(__MODULE__, who, fn -> {:commit, compared(who, MapSet.new(running))} end)
    :ok
  end

  defp compared(who, running) do
    Task.Supervisor.start_child(OneCore.Asks, fn ->
      seen = artifacts(who)
      gone = MapSet.difference(running, seen)
      added = MapSet.difference(seen, running)

      if gone != MapSet.new() or added != MapSet.new(),
        do:
          Logger.warning(
            "apps seen by #{who} differ from what's installed: not seen #{inspect(Enum.sort(gone))}, " <>
              "seen and not installed #{inspect(Enum.sort(added))}"
          )
    end)

    :compared
  end
end
