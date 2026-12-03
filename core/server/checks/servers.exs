# The network's list of servers, which a server given the network's keys puts itself on as it first starts
# (`OneCore.Servers.joined?/2`), and an owner takes one off (`remove_server`), checked in every interleaving their calls
# could take, with the internet losing a write on its way or its answer after it landed: `elixir
# core/server/checks/servers.exs`. It runs One Core's own `Bucket.update/2` and `Servers.List` over the model
# checker's bucket (`core/server/checks/explore/bucket.ex`).
root = Path.expand("../../..", __DIR__)
Mix.install([{:explore, path: Path.join(root, "tooling/explore")}, {:fuse, "~> 2.5"}])

Code.with_diagnostics([log: false], fn ->
  for file <- ~w(core/server/lib/one_core/edge/unreachable.ex core/server/lib/one_core/bucket.ex core/server/lib/one_core/servers/list.ex core/server/checks/explore/bucket.ex),
      do: Code.require_file(file, root)
end)

world = fn listed ->
  fn ->
    :fuse.install(:bucket_fuse, {{:standard, 5, 10_000}, {:reset, 60_000}})
    Explore.Bucket.start()
    if listed, do: Explore.Bucket.put("network/servers", JSON.encode!(listed))
  end
end

listed = fn -> (data = Explore.Bucket.get("network/servers")) && JSON.decode!(data) end
joins = fn key -> fn _world -> OneCore.Bucket.update("network/servers", &OneCore.Servers.List.add(&1, key)) end end
removes = fn key -> fn _world -> OneCore.Bucket.update("network/servers", &OneCore.Servers.List.remove(&1, key)) end end
told = fn run, who -> run.results[who] == {:ok, :ok} end

Explore.main([
  %{
    # A new network's first two servers start at once, each putting itself on a list that isn't there yet.
    name: "two servers put themselves on a list there isn't yet, and one write is lost",
    world: world.(nil),
    requests: %{a: joins.("a"), b: joins.("b")},
    crashes: 1,
    loses: 1,
    always: fn run ->
      missing = for who <- [:a, :b], told.(run, who), to_string(who) not in (listed.() || []), do: who
      dupes = (listed.() || []) -- Enum.uniq(listed.() || [])
      cond do
        missing != [] -> "#{inspect(missing)} were told they're on the list, and it's #{inspect(listed.())}"
        dupes != [] -> "the list has #{inspect(dupes)} twice: #{inspect(listed.())}"
        true -> nil
      end
    end
  },
  %{
    # A server joins while an owner takes another off: neither undoes the other.
    name: "a server joins while an owner takes another off, and one write is lost",
    world: world.(["a", "b"]),
    requests: %{c: joins.("c"), b: removes.("b")},
    crashes: 1,
    loses: 1,
    always: fn run ->
      cond do
        told.(run, :c) and "c" not in listed.() -> "c was told it joined, and the list is #{inspect(listed.())}"
        told.(run, :b) and "b" in listed.() -> "b was taken off, and the list is #{inspect(listed.())}"
        "a" not in listed.() -> "a went, which nobody took off: #{inspect(listed.())}"
        true -> nil
      end
    end
  },
  %{
    # The network's last two servers are each taken off at once: it keeps one.
    name: "an owner takes off both of the network's servers at once",
    world: world.(["a", "b"]),
    requests: %{a: removes.("a"), b: removes.("b")},
    crashes: 0,
    loses: 1,
    always: fn run -> if listed.() == [], do: "the network has no server left: #{inspect(run.results)}" end
  }
])
