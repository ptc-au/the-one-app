# An app uninstalled to Recently Deleted, in every interleaving: `elixir core/server/checks/uninstalled.exs`.
#
# Alice uninstalls Notes (`OneCore.Apps.Lifecycle.uninstall/4`) as another server acting for her starts and settles
# (`settle/0`), over the model checker's bucket, with a server stopping at any step and Soft Delete, which observes
# `uninstalled`, raising or its answer lost. After each interleaving, and a settle as a server that stopped starts
# again, with nothing failing: Notes is in Recently Deleted and Soft Delete keeps it as one item, its outbox empty, or
# Notes is still installed and Soft Delete keeps nothing of it; never two items.
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

# What the lifecycle relies on from outside its own code, beyond the bucket's (`assumptions.exs`), each with what says
# so. Anything else is the environment's choice, which every interleaving takes.
_assumptions = [
  %{
    id: "settle-at-start",
    says: "A server that stopped starts again, and settles as it starts (`OneCore.Apps.Lifecycle.init/1`).",
    doc: "core/server/lib/one_core/apps/lifecycle.ex",
    rules_out: "an outbox nothing tells again"
  },
  %{
    id: "observer-once",
    says: "An app that observes a moment takes it once by what it's about, however often it's told it: Soft Delete by `item`.",
    doc: "apps/soft-delete/server/soft_delete.ex",
    rules_out: "an uninstall kept as two items where it was told twice"
  }
]

owner = "users/alice"

# What the lifecycle asks of the rest of One Core, as a network where only Notes is installed for Alice answers it.
defmodule OneCore.Apps do
  def versions(_owners), do: []
  def chain(owner), do: [owner, "network"]
  def changed(_owners), do: :ok
  def sync(_owner, _loaded \\ []), do: :ok
end

defmodule OneCore.Apps.Requires, do: (def required_by(_owner, _name), do: [])
defmodule OneCore.Apps.Deploy, do: (def deployed, do: []; def launcher?(_version), do: false)
defmodule OneCore.Apps.Version, do: defstruct([:own, :title])
defmodule OneCore.Server, do: (def notify_servers(_owners, _what \\ nil), do: :ok)
defmodule OneCore.Servers, do: (def here, do: ["users/alice"])

# Soft Delete: told is a step, at which its hook may raise (`:dropped`), or keep the item and its answer be lost
# (`:lost`). It keeps an item once by its id, as its `{:delete, record}` move is refused for one that's there.
defmodule OneCore.Hooks do
  # As an observer told what happened from memory, once: what a moment of an artifact is, nobody here observes.
  def observe("changed", _about, _principal), do: :ok

  def observe(hook, about, {_actor, subject} = principal) do
    for installed <- hooking(hook, subject), do: observe(installed, hook, about, principal)
    :ok
  end

  def hooking("uninstalled", "users/alice"), do: [{"network", "soft-delete"}]

  def observe({"network", "soft-delete"}, "uninstalled", about, _principal) do
    case Explore.step("tell soft-delete", {:write, :items}, true) do
      :dropped ->
        {:error, "soft-delete raised"}

      move ->
        :ets.insert_new(:items, {about["item"], about["name"]})
        if move == :lost, do: {:error, "soft-delete didn't answer within 10 seconds"}, else: :ok
    end
  end
end

Explore.require(
  root,
  ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/checks/explore/bucket.ex
     core/server/lib/one_core/artifact.ex core/server/lib/one_core/apps/installed.ex core/server/lib/one_core/apps/lifecycle.ex)
)

alias OneCore.Apps.{Installed, Lifecycle}
Logger.configure(level: :critical)

world = fn ->
  :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
  Explore.Bucket.start()
  if :ets.whereis(:items) != :undefined, do: :ets.delete(:items)
  :ets.new(:items, [:named_table, :public])
  installed = %{"app" => "network/notes", "state" => "installed", "by" => owner, "at" => 0}
  Explore.Bucket.put("#{owner}/installs", JSON.encode!(%{"apps" => %{"notes" => installed}}))
  Explore.Bucket.put("network/notes/installed/#{owner}", "")
end

# What's wrong once a server that stopped starts again and settles, with nothing failing, or nil.
lost = fn _run ->
  Lifecycle.settle()
  record = Installed.read(owner)["notes"]
  items = :ets.tab2list(:items)

  cond do
    length(items) > 1 -> "Soft Delete keeps Notes as #{length(items)} items: #{inspect(items)}"
    record["state"] == "recently_deleted" and items == [] -> "Notes is in Recently Deleted, and Soft Delete keeps nothing of it"
    record["state"] == "recently_deleted" and record["outbox"] -> "Notes's outbox is still to be told, though Soft Delete answered"
    record["state"] == "installed" and items != [] -> "Notes is installed, and Soft Delete keeps it as deleted"
    record["state"] not in ["installed", "recently_deleted"] -> "Notes is #{inspect(record)}"
    true -> nil
  end
end

Explore.main([
  %{
    name: "an app uninstalled as another server settles, with a server stopping and Soft Delete failing",
    world: world,
    requests: %{
      uninstall: fn _ -> Lifecycle.uninstall(owner, "notes", {owner, owner}) end,
      settle: fn _ -> Lifecycle.settle() end
    },
    crashes: 1,
    loses: 1,
    always: lost
  }
])
